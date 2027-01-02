import {
  actualSourceIdForModel,
  addModelFavorite,
  agentDeviceFavoriteSource,
  chatEligibleSourcesForModel,
  getModel,
  isCustomRoutedProvider,
  isModelVisible,
  isPluginEngineProviderId,
  isSelectedSourceDisconnected,
  listedMobileEntries,
  matchesEntry,
  mobileCostMarks,
  mobileCycleQuota,
  mobileProviderAccountTitle,
  mobileQuotaSource,
  mobileUnifiedEntries,
  mobileWeeklyQuota,
  MODEL_GROUP_EFFORTS,
  MODEL_GROUP_FAVORITE_PROVIDER_ID,
  MODEL_GROUP_FAVORITE_WIRE_AGENT,
  modelKey,
  modelNeedsReselection,
  modelSupportsFastMode,
  nativeDefaultSourceId,
  orderEffortsForDisplay,
  parseAgentDeviceFavoriteSource,
  parseCompanionModelGroups,
  parseModelFavorites,
  parseProviderShareFavoriteSource,
  PLUGIN_ENGINE_FAVORITE_WIRE_AGENT,
  PLUGIN_ENGINE_PROVIDER_PREFIX,
  pluginEngineKeyFromProviderId,
  providerMonogram,
  quickSpeedFast,
  quickSpeedOf,
  quotaCountdown,
  quotaLevelFromRemaining,
  remoteInvocationModels,
  resolveMobileModelConfig,
  resolveModelBrand,
  sameConfiguration,
  withEffectiveModelContextWindows,
} from './protocol.generated';
import { managementText } from './homeManagement';
import { modelBrand, providerBrand } from './modelBrand';
import { modelControls, modelParameters } from './modelPicker';

const PROVIDER_TITLE = { anthropic: 'Anthropic', openai: 'OpenAI', xd: 'Cindy AI' };
const BUILTIN_AGENTS = ['claude-code', 'codex', 'pi'];
const PLUGIN_EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const MODEL_BRAND_TABS_FROM = 3;
const COMPACT_2 = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2, useGrouping: false });
const COMPACT_4 = new Intl.NumberFormat('en-US', { maximumFractionDigits: 4, useGrouping: false });

export const MODEL_GROUPS_FILTER_ID = 'model-groups';
export const PLUGIN_ENGINE_DEFAULT_MODEL = 'default';

export function formatContextWindow(tokens) {
  if (typeof tokens !== 'number' || !Number.isFinite(tokens) || tokens <= 0) return '';
  if (tokens >= 1000000) {
    const m = tokens / 1000000;
    return `${Number.isInteger(m) ? m : Number(m.toFixed(1))}M`;
  }
  if (tokens >= 1000) {
    const k = tokens / 1000;
    return `${Number.isInteger(k) ? k : Number(k.toFixed(0))}K`;
  }
  return String(tokens);
}

export function providerDisplayTitle(provider) {
  if (!provider) return '';
  if (provider.id === 'xd') return provider.name?.startsWith('Cindy AI · ') ? provider.name : PROVIDER_TITLE.xd;
  return PROVIDER_TITLE[provider.id] ?? provider.name ?? provider.id ?? '';
}

export function providerSectionTitle(provider) {
  if (!provider) return '';
  const titled = { ...provider, name: providerDisplayTitle(provider) };
  return mobileProviderAccountTitle(titled);
}

export function agentDisplayLabel(agent) {
  if (agent === 'claude-code' || agent === 'cc') return 'Claude Code';
  if (agent === 'codex') return 'Codex';
  if (agent === 'pi') return 'Pi';
  if (agent === 'acp') return 'Plugin';
  return agent || '';
}

export function agentShortBadge(agent) {
  if (agent === 'claude-code' || agent === 'cc') return 'Claude';
  if (agent === 'codex') return 'Codex';
  if (agent === 'pi') return 'Pi';
  return '';
}

export function effortDisplayLabel(effort, locale, customNames) {
  if (!effort) return '';
  if (customNames?.[effort]) return customNames[effort];
  return managementText(locale, 'models.options.effortLevels.' + effort) || effort;
}

export function codexEffortDescription(agent, efforts, effort, locale) {
  if (agent !== 'codex' || !effort || !Array.isArray(efforts)) return '';
  if (!efforts.includes('ultra') && !efforts.includes('persistent')) return '';
  return managementText(locale, 'models.options.codexEffortDescriptions.' + effort) || '';
}

export function speedDisplayLabel(fast, locale) {
  return managementText(locale, 'models.options.speed.' + quickSpeedOf(fast));
}

export function formatPriceDetails(pricing, provider, modelId, locale) {
  if (!pricing || (provider && provider.id !== 'xd')) return { priceLine: '', discountLabel: '' };
  const quote = pricing[modelId];
  if (!quote || typeof quote.inputUsdPerMtok !== 'number' || typeof quote.outputUsdPerMtok !== 'number') {
    return { priceLine: '', discountLabel: '' };
  }
  const fmt = v => '$' + (v > 0 && v < 0.01 ? COMPACT_4 : COMPACT_2).format(v);
  const priceLine = managementText(locale, 'models.picker.priceLine', {
    input: fmt(quote.inputUsdPerMtok),
    output: fmt(quote.outputUsdPerMtok),
  });
  let discountLabel = '';
  const stdIn = quote.standardInputUsdPerMtok;
  const stdOut = quote.standardOutputUsdPerMtok;
  if (typeof stdIn === 'number' && stdIn > 0 && typeof stdOut === 'number' && stdOut > 0) {
    const gapIn = 1 - quote.inputUsdPerMtok / stdIn;
    const gapOut = 1 - quote.outputUsdPerMtok / stdOut;
    if (gapIn > 0.0005 && gapOut > 0.0005 && Math.abs(gapIn - gapOut) < 0.01) {
      discountLabel = managementText(locale, 'models.picker.discountedVsStandard', {
        percent: COMPACT_2.format(gapIn * 100),
      });
    }
  }
  return { priceLine, discountLabel };
}

export function formatQuotaLabel(quota, locale, now = Date.now()) {
  if (!quota || typeof quota.remaining !== 'number') return '';
  const cycle = mobileCycleQuota(quota);
  const unitLabel = unit => managementText(locale, 'models.unified.timeUnit.' + unit) || unit[0];
  const countdown = cycle.resetsAt ? quotaCountdown(cycle.resetsAt, now, unitLabel, quota.windowMinutes) : null;
  const resetText = countdown
    ? managementText(locale, 'models.unified.quotaResetIn', { duration: countdown })
    : '';
  return resetText ? `${cycle.remaining}% · ${resetText}` : `${cycle.remaining}%`;
}

export function normalizePluginEngines(raw) {
  const list = Array.isArray(raw) ? raw : Array.isArray(raw?.engines) ? raw.engines : [];
  const engines = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const key = typeof item.key === 'string' && item.key.trim() ? item.key.trim() : '';
    const providerId = typeof item.providerId === 'string' && item.providerId.trim()
      ? item.providerId.trim() : (key ? PLUGIN_ENGINE_PROVIDER_PREFIX + key : '');
    const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : key;
    if (!key || !providerId || !name) continue;
    if (item.hidden === true) continue;
    const availability = item.availability && typeof item.availability === 'object'
      ? { state: item.availability.state || 'unknown', message: typeof item.availability.message === 'string' ? item.availability.message : '' }
      : { state: 'available', message: '' };
    const models = Array.isArray(item.models) ? item.models.filter(m => m && typeof m.id === 'string' && m.id).map(m => ({
      id: m.id,
      displayName: typeof m.displayName === 'string' && m.displayName ? m.displayName : (typeof m.name === 'string' && m.name ? m.name : m.id),
      description: typeof m.description === 'string' ? m.description : '',
      efforts: orderEffortsForDisplay(Array.isArray(m.efforts) ? m.efforts.filter(e => PLUGIN_EFFORTS.includes(e)) : []),
      defaultEffort: typeof m.defaultEffort === 'string' && PLUGIN_EFFORTS.includes(m.defaultEffort) ? m.defaultEffort : '',
    })) : [];
    const defaultAllowed = item.defaultModelAllowed !== false;
    if (!models.length && defaultAllowed) {
      models.push({ id: PLUGIN_ENGINE_DEFAULT_MODEL, displayName: '', description: '', efforts: [], defaultEffort: '' });
    }
    if (!models.length) continue;
    engines.push({
      key,
      providerId,
      name,
      iconDataUrl: typeof item.iconDataUrl === 'string' && item.iconDataUrl.startsWith('data:image/') ? item.iconDataUrl : '',
      availability,
      models,
      defaultPermissionMode: typeof item.defaultPermissionMode === 'string' ? item.defaultPermissionMode : 'ask',
    });
  }
  return engines;
}
const PLUGIN_DEFAULT_PERMS = [{ id: 'ask', displayName: 'Default permissions' }, { id: 'auto', displayName: 'Auto-review' }, { id: 'bypassPermissions', displayName: 'Full access' }];
export function pluginEnginePermissionModes(raw, providerId) {
  if (typeof providerId !== 'string' || !providerId.trim()) return [PLUGIN_DEFAULT_PERMS[0], PLUGIN_DEFAULT_PERMS[2]];
  const key = pluginEngineKeyFromProviderId(providerId);
  const engine = (Array.isArray(raw) ? raw : Array.isArray(raw?.engines) ? raw.engines : []).find(e => e && (e.providerId === providerId || (key && e.key === key)));
  if (!engine) return [PLUGIN_DEFAULT_PERMS[0], PLUGIN_DEFAULT_PERMS[2]];
  const modes = Array.isArray(engine.permissionModes) ? engine.permissionModes.filter(m => m?.id).map(m => ({ id: String(m.id), displayName: String(m.displayName || m.id) })) : [];
  return modes.length ? modes : PLUGIN_DEFAULT_PERMS;
}
export function normalizeModelGroups(raw) {
  const parsed = parseCompanionModelGroups(raw);
  if (!Array.isArray(parsed)) return [];
  return parsed.filter(group => group && group.id && group.name);
}

export function safeParseFavorites(raw) {
  const list = Array.isArray(raw) ? raw : Array.isArray(raw?.items) ? raw.items : null;
  if (!list) return [];
  try { return parseModelFavorites(list); }
  catch { return []; }
}

export function normalizeFavorites(raw) {
  return safeParseFavorites(raw).map(item => ({
    uid: item.uid,
    providerId: item.providerId,
    modelId: item.modelId,
    agent: item.agent === 'cc' ? 'claude-code' : item.agent,
    effort: item.effort || '',
    fast: item.fast || false,
    raw: item,
  }));
}

export function buildFavoriteMutation(beforeRaw, target, mode, existingUid) {
  const wireAgent = target.kind === 'group' ? MODEL_GROUP_FAVORITE_WIRE_AGENT
    : target.kind === 'plugin' ? PLUGIN_ENGINE_FAVORITE_WIRE_AGENT
    : target.agent === 'claude-code' ? 'cc' : target.agent;
  const wireProviderId = target.kind === 'group' ? MODEL_GROUP_FAVORITE_PROVIDER_ID
    : target.remoteDeviceId ? agentDeviceFavoriteSource({ deviceId: target.remoteDeviceId, providerId: target.provider })
    : target.provider;
  const wireModelId = target.kind === 'group' ? target.modelGroupId : target.model;
  const item = {
    providerId: wireProviderId,
    modelId: wireModelId,
    agent: wireAgent,
    ...(target.effort ? { effort: target.effort } : {}),
    ...(target.fastMode === 'ultrafast' ? { fast: 'ultrafast' } : target.fastMode ? { fast: true } : {}),
  };
  if (mode === 'remove') {
    const expected = (beforeRaw || []).find(entry => entry.uid === existingUid);
    return expected ? { kind: 'remove', expected } : null;
  }
  if (mode === 'update' && existingUid) {
    const expected = (beforeRaw || []).find(entry => entry.uid === existingUid);
    return expected ? { kind: 'update', expected, item } : { kind: 'add', item };
  }
  return { kind: 'add', item };
}

export function isOptionBudgetDisabled(provider, apiKeyPresent) {
  if (!provider || apiKeyPresent !== false) return false;
  return provider.id === 'xd' && provider.access?.kind !== 'subscription';
}

export function matchesFavoriteEntry(fav, opt) {
  if (!fav || !opt) return false;
  if (opt.kind === 'group') {
    return fav.providerId === MODEL_GROUP_FAVORITE_PROVIDER_ID && fav.modelId === opt.modelGroupId;
  }
  if (opt.kind === 'plugin') {
    return fav.providerId === opt.provider && fav.modelId === opt.model;
  }
  if (opt.remoteDeviceId) {
    const parsed = parseAgentDeviceFavoriteSource(fav.providerId);
    if (!parsed || parsed.deviceId !== opt.remoteDeviceId || parsed.providerId !== opt.provider) return false;
  } else {
    if (fav.providerId !== opt.provider) return false;
  }
  return fav.modelId === opt.model && fav.agent === opt.agent &&
    (fav.effort || '') === (opt.effort || '') && (fav.fast || false) === (opt.fastMode || false);
}

export function buildUnifiedPickerCatalog({
  providers = [],
  visibilityOverrides,
  availableAgents = BUILTIN_AGENTS,
  pluginEngines = [],
  modelGroups = [],
  remoteCatalogs = [],
  pricing = null,
  apiKeyPresent = undefined,
  quotas = {},
  favorites = [],
  presets = {},
  engineOverrides = {},
  fastCapableByAgent = {},
  existingSession = false,
  current = {},
  locale = 'zh-CN',
  now = Date.now(),
}) {
  const agents = availableAgents.filter(a => BUILTIN_AGENTS.includes(a));
  const activeAgents = agents.length ? agents : BUILTIN_AGENTS;
  const keepModel = existingSession && current.model && activeAgents.includes(current.agent) && !current.remoteDeviceId
    ? { providerId: current.provider || null, modelId: current.model, agent: current.agent } : undefined;
  const normalizedProviders = providers.map(provider => withEffectiveModelContextWindows(provider));
  const rawEntries = mobileUnifiedEntries(normalizedProviders, activeAgents, visibilityOverrides, existingSession, keepModel);
  const visibleEntries = listedMobileEntries(rawEntries, normalizedProviders, current.model && !current.remoteDeviceId
    ? { providerId: current.provider || null, modelId: current.model } : null);
  const providerById = new Map(normalizedProviders.map(p => [p.id, p]));
  const options = [];
  const filters = [{ id: 'all', label: managementText(locale, 'models.unified.all') || 'All', kind: 'all' }];
  const brandMap = new Map();

  if (modelGroups.length) {
    filters.push({ id: MODEL_GROUPS_FILTER_ID, label: managementText(locale, 'models.modelGroups.title') || 'Smart Models', kind: 'group' });
    const groupHeading = managementText(locale, 'models.modelGroups.title') || 'Smart Models';
    for (const group of modelGroups) {
      const strategyKey = group.strategy || 'expiring';
      const strategyLabel = managementText(locale, 'models.modelGroups.strategy.' + strategyKey) || strategyKey;
      const sourceCount = group.sources || group.sourceCount || group.candidateCount || 0;
      const defaultGroupEffort = group.routeEffort || group.effort || '';
      const presetKey = JSON.stringify(['group', group.id]);
      const preset = presets[presetKey] || {};
      const effort = preset.effort || (current.modelGroupId === group.id ? current.effort : '') || defaultGroupEffort;
      const opt = {
        id: JSON.stringify(['group', group.id]),
        kind: 'group',
        modelGroupId: group.id,
        title: group.name,
        summary: groupHeading,
        provider: MODEL_GROUPS_FILTER_ID,
        providerTitle: groupHeading,
        model: group.id,
        agent: group.fallback?.harness === 'claude' ? 'claude-code' : (group.fallback?.harness || current.agent || 'codex'),
        agents: [],
        recommendedAgent: '',
        efforts: [...MODEL_GROUP_EFFORTS],
        defaultEffort: defaultGroupEffort,
        effort,
        fastMode: false,
        supportsFast: false,
        supportsUltrafast: false,
        contextWindow: 0,
        contextLabel: '',
        costMarks: '',
        priceLine: '',
        discountLabel: '',
        quotaLabel: '',
        disabled: false,
        disabledReason: '',
        brand: { kind: 'cindy', monogram: 'S' },
        sourceBrand: { kind: 'cindy', monogram: 'S' },
        sectionKind: 'group',
        sectionKey: MODEL_GROUPS_FILTER_ID,
        sectionTitle: groupHeading,
        sectionBrand: undefined,
        sectionQuota: '',
        strategyLabel,
        sourceCount,
        modelBrandKey: '',
        remoteDeviceId: '',
        remoteDeviceName: '',
        searchText: `${group.name} ${strategyLabel} ${groupHeading}`.toLowerCase(),
      };
      const fav = favorites.find(item => matchesFavoriteEntry(item, opt));
      opt.favorite = !!fav;
      opt.favoriteUid = fav?.uid || '';
      options.push(opt);
    }
  }

  for (const engine of pluginEngines) {
    const filterId = 'plugin:' + engine.key;
    const brand = { kind: '', monogram: providerMonogram(engine.name), dataUrl: engine.iconDataUrl || undefined };
    const unavailable = engine.availability?.state === 'unavailable';
    filters.push({ id: filterId, label: engine.name, kind: 'plugin', brand, disabledReason: unavailable ? engine.availability.message : '' });
    for (const model of engine.models) {
      const displayName = model.id === PLUGIN_ENGINE_DEFAULT_MODEL
        ? (managementText(locale, 'models.pluginEngines.defaultModel') || engine.name) : model.displayName;
      const presetKey = JSON.stringify(['acp', engine.providerId, model.id]);
      const preset = presets[presetKey] || {};
      const isCurrent = current.agent === 'acp' && current.provider === engine.providerId && current.model === model.id;
      const effort = (isCurrent ? current.effort : '') || preset.effort || model.defaultEffort || model.efforts[0] || '';
      const opt = {
        id: JSON.stringify(['plugin', engine.providerId, model.id]),
        kind: 'plugin',
        title: displayName,
        summary: engine.name,
        provider: engine.providerId,
        providerTitle: engine.name,
        model: model.id,
        agent: 'acp',
        agents: ['acp'],
        recommendedAgent: 'acp',
        efforts: model.efforts,
        defaultEffort: model.defaultEffort || '',
        effort,
        fastMode: false,
        supportsFast: false,
        supportsUltrafast: false,
        contextWindow: 0,
        contextLabel: '',
        costMarks: '',
        priceLine: '',
        discountLabel: '',
        quotaLabel: '',
        disabled: unavailable,
        disabledReason: unavailable ? engine.availability.message : '',
        brand,
        sourceBrand: brand,
        sectionKind: 'plugin',
        sectionKey: filterId,
        sectionTitle: engine.name,
        sectionBrand: undefined,
        sectionQuota: '',
        modelBrandKey: '',
        remoteDeviceId: '',
        remoteDeviceName: '',
        searchText: `${displayName} ${model.id} ${engine.name}`.toLowerCase(),
      };
      const fav = favorites.find(item => matchesFavoriteEntry(item, opt));
      opt.favorite = !!fav;
      opt.favoriteUid = fav?.uid || '';
      options.push(opt);
    }
  }

  const seenFilterIds = new Set(filters.map(f => f.id));
  const addUnifiedEntries = (entries, sourceProviders, remoteDevice) => {
    const map = new Map(sourceProviders.map(p => [p.id, p]));
    const grouped = new Map();
    for (const entry of entries) {
      const list = grouped.get(entry.providerId) || [];
      list.push(entry);
      grouped.set(entry.providerId, list);
    }
    for (const [providerId, groupEntries] of grouped) {
      const provider = map.get(providerId);
      if (!provider) continue;
      const source = providerBrand(provider);
      const baseTitle = providerSectionTitle(provider);
      const sectionTitle = remoteDevice
        ? managementText(locale, 'models.unified.remoteProvider', { provider: baseTitle, device: remoteDevice.name }) || `${baseTitle} · ${remoteDevice.name}`
        : baseTitle;
      const filterId = remoteDevice ? `remote:${remoteDevice.id}:${providerId}` : `provider:${providerId}`;
      const quotaRaw = remoteDevice ? null : quotas[providerId];
      const quotaSource = mobileQuotaSource(provider);
      const providerQuota = quotaRaw && quotaSource ? mobileWeeklyQuota(quotaSource, quotaRaw, now) : null;
      const sectionQuota = providerQuota ? formatQuotaLabel(providerQuota, locale, now) : '';
      if (!seenFilterIds.has(filterId)) {
        seenFilterIds.add(filterId);
        filters.push({
          id: filterId,
          label: providerDisplayTitle(provider),
          kind: remoteDevice ? 'remote' : 'provider',
          brand: source,
          remoteDeviceId: remoteDevice?.id || '',
          remoteDeviceName: remoteDevice?.name || '',
          quotaRemaining: providerQuota ? mobileCycleQuota(providerQuota).remaining : undefined,
          quotaLevel: providerQuota ? quotaLevelFromRemaining(mobileCycleQuota(providerQuota).remaining) : '',
          quotaLabel: sectionQuota,
        });
      }
      const budgetDisabled = !remoteDevice && isOptionBudgetDisabled(provider, apiKeyPresent);
      for (const entry of groupEntries) {
        const key = modelKey(providerId, entry.modelId);
        const override = engineOverrides[remoteDevice ? `${remoteDevice.id}:${key}` : key];
        const isSameDevice = (remoteDevice?.id || '') === (current.remoteDeviceId || '');
        const isCurrent = isSameDevice && !current.modelGroupId &&
          (current.provider ? current.provider === providerId : true) &&
          matchesEntry(entry, current.model || '');
        const live = isCurrent && activeAgents.includes(current.agent) ? {
          providerId,
          modelId: current.model,
          agent: current.agent,
          effort: current.effort || '',
          fast: current.fastMode || false,
        } : undefined;
        const resolved = resolveMobileModelConfig(entry, {
          live,
          pinned: existingSession && activeAgents.includes(current.agent) ? current.agent : undefined,
          override,
          memory: {
            getEffort: (agent, pid, mid) => presets[JSON.stringify([agent, pid, mid])]?.effort,
            getFast: (agent, pid, mid) => presets[JSON.stringify([agent, pid, mid])]?.fastMode,
          },
          fastCapable: agent => fastCapableByAgent[agent] !== false,
        });
        const cap = entry.capabilities[resolved.agent] || Object.values(entry.capabilities).find(Boolean);
        if (!cap) continue;
        const orderedEfforts = orderEffortsForDisplay(cap.efforts || []);
        const controls = modelControls({ ...cap, efforts: orderedEfforts });
        const presetKey = JSON.stringify([resolved.agent, providerId, cap.wireModelId]);
        const savedPreset = presets[presetKey];
        const activeState = isCurrent && resolved.agent === current.agent ? { effort: current.effort, fastMode: current.fastMode } : undefined;
        const params = modelParameters(controls, savedPreset, activeState);
        const rowQuota = quotaRaw && quotaSource ? mobileWeeklyQuota(quotaSource, quotaRaw, now, cap.wireModelId) : null;
        const quotaLabel = rowQuota ? formatQuotaLabel(rowQuota, locale, now) : '';
        const costMarks = mobileCostMarks(provider, cap.wireModelId, resolved.agent, pricing) || '';
        const priceInfo = formatPriceDetails(pricing, provider, cap.wireModelId, locale);
        const brandInfo = resolveModelBrand({ id: entry.modelId });
        const brandKey = brandInfo?.key || '';
        if (brandInfo?.key && !brandMap.has(brandInfo.key)) brandMap.set(brandInfo.key, brandInfo.label || brandInfo.key);
        const contextLabel = formatContextWindow(cap.contextWindow);
        const id = remoteDevice
          ? JSON.stringify(['remote', remoteDevice.id, providerId, cap.wireModelId, resolved.agent])
          : JSON.stringify([providerId, cap.wireModelId]);
        const opt = {
          id,
          kind: 'model',
          title: entry.displayName || cap.wireModelId,
          summary: sectionTitle,
          provider: providerId,
          providerTitle: baseTitle,
          model: cap.wireModelId,
          canonicalModelId: entry.modelId,
          agent: resolved.agent,
          agents: [...(entry.candidates || [resolved.agent])],
          recommendedAgent: entry.recommended || resolved.agent,
          capabilitiesByAgent: entry.capabilities,
          efforts: orderedEfforts,
          defaultEffort: controls.defaultEffort,
          effortNames: controls.effortNames,
          effort: params.effort,
          fastMode: params.fastMode,
          supportsFast: controls.supportsFast && fastCapableByAgent[resolved.agent] !== false,
          supportsUltrafast: controls.supportsUltrafast && fastCapableByAgent[resolved.agent] !== false,
          contextWindow: cap.contextWindow || 0,
          contextLabel,
          costMarks,
          priceLine: priceInfo.priceLine,
          discountLabel: priceInfo.discountLabel,
          quotaLabel,
          quotaRemaining: rowQuota ? mobileCycleQuota(rowQuota).remaining : undefined,
          disabled: budgetDisabled,
          disabledReason: budgetDisabled ? (managementText(locale, 'models.picker.budgetDisabledHint') || '') : '',
          brand: modelBrand(entry.icon, source),
          sourceBrand: source,
          sectionKind: remoteDevice ? 'remote' : 'provider',
          sectionKey: filterId,
          sectionTitle,
          sectionBrand: undefined,
          sectionQuota,
          activeSource: !remoteDevice && (current.provider ? current.provider === providerId : providerId === actualSourceIdForModel(providers, null, cap.wireModelId, resolved.agent)),
          remoteDeviceId: remoteDevice?.id || '',
          remoteDeviceName: remoteDevice?.name || '',
          modelGroupId: '',
          modelBrandKey: brandKey,
          searchText: `${entry.displayName} ${entry.modelId} ${cap.wireModelId} ${sectionTitle} ${agentShortBadge(resolved.agent)} ${brandKey}`.toLowerCase(),
        };
        const fav = favorites.find(item => matchesFavoriteEntry(item, opt));
        opt.favorite = !!fav;
        opt.favoriteUid = fav?.uid || '';
        options.push(opt);
      }
    }
  };

  addUnifiedEntries(visibleEntries, normalizedProviders, null);

  for (const remote of remoteCatalogs) {
    if (!remote?.deviceId || !Array.isArray(remote.providers) || !remote.providers.length) continue;
    const remoteProviders = remote.providers
      .map(provider => remoteInvocationModels(provider))
      .filter(provider => activeAgents.some(agent => provider.models?.[agent]?.length > 0));
    if (!remoteProviders.length) continue;
    const remoteEntries = mobileUnifiedEntries(remoteProviders, activeAgents, remote.modelVisibilityOverrides, false);
    if (!remoteEntries.length) continue;
    addUnifiedEntries(remoteEntries, remoteProviders, { id: remote.deviceId, name: remote.deviceName || remote.deviceId });
  }

  const subTabs = [
    { key: 'all', label: managementText(locale, 'models.unified.subTabAll') || 'All' },
    { key: 'favorites', label: managementText(locale, 'models.unified.favorites') || 'Favorites' },
  ];
  if (brandMap.size >= MODEL_BRAND_TABS_FROM) {
    for (const [key, label] of brandMap) {
      subTabs.push({ key: 'brand:' + key, label });
    }
  }

  return { filters, subTabs, options, favorites };
}

export function filterUnifiedOptions(options, { filter = 'all', subTab = 'all', query = '', locale = 'zh-CN' } = {}) {
  const q = (query || '').trim().toLowerCase();
  const filtered = (options || []).filter(opt => {
    if (q) return (opt.searchText || `${opt.title} ${opt.model} ${opt.summary}`).toLowerCase().includes(q);
    if (filter && filter !== 'all' && opt.sectionKey !== filter) return false;
    if (subTab === 'favorites') return !!opt.favorite;
    if (subTab && subTab.startsWith('brand:')) return opt.modelBrandKey === subTab.slice(6);
    return true;
  });

  const favTitle = managementText(locale, 'models.unified.favorites') || 'Favorites';
  const showPinnedFavorites = !q && filter === 'all' && subTab === 'all';
  const pinnedFavorites = showPinnedFavorites ? filtered.filter(opt => opt.favorite).map((opt, idx) => ({
    ...opt,
    listKey: 'fav:' + opt.id,
    sectionKind: 'favorites',
    sectionBrand: idx === 0 ? { kind: 'cindy', monogram: '★' } : undefined,
    sectionTitle: favTitle,
    sectionQuota: '',
    summary: favTitle,
  })) : [];

  const seenSections = new Set();
  const body = filtered.map(opt => {
    const firstInSection = !seenSections.has(opt.sectionKey);
    if (firstInSection) seenSections.add(opt.sectionKey);
    return {
      ...opt,
      listKey: opt.id,
      sectionBrand: firstInSection ? (opt.sourceBrand || opt.brand || { kind: '', monogram: providerMonogram(opt.sectionTitle || opt.summary || '?') }) : undefined,
    };
  });

  return [...pinnedFavorites, ...body];
}

export function computeModelWarning({ providers = [], visibilityOverrides, agent, provider, model, ready = false, legacyPicker = false, modelGroupId = '', remoteDeviceId = '' }) {
  if (!model || !agent || legacyPicker || modelGroupId || remoteDeviceId || !ready) return '';
  if (modelNeedsReselection(visibilityOverrides, agent, model, provider || null)) return 'hidden';
  if (provider && !isPluginEngineProviderId(provider) && isSelectedSourceDisconnected({
    providers, providerId: provider, modelId: model, agentKind: agent, loading: false, error: null, ready: true,
  })) return 'disconnected';
  return '';
}
