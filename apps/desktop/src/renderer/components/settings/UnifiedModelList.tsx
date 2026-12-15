import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { SearchInput } from '@/components/ui/search-input';
import { localizedModelName, localizedBrandName, matchesModelName } from '@/lib/modelDisplayNames';
import { modelManagementState } from './modelManagementState';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  GripVertical,
  Info,
  Lock,
  RefreshCw,
  RotateCcw,
  Search,
  SlidersHorizontal,
} from 'lucide-react';

import { SegmentedControl } from '@/components/ui/segmented-control';
import { Select } from '@/components/ui/select';
import { cn } from '@/lib/utils';
import { toast } from '@/lib/toast';
import { Tip } from '@/components/ui/tooltip';
import { Switch } from '@/components/ui/switch';
import { providersSettings } from './ProvidersSection.settings-search';
import { Spinner } from '@/components/ui/spinner';
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
} from '@/components/ui/dropdown-menu';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { CustomProviderIcon } from '@/components/icons/CustomProviderIcon';
import { isProviderConnectionIcon, isProviderConnectionImage } from '@cindy/model-providers/branding';
import { ProviderLogoMark } from '@/components/icons/ProviderLogoMark';
import {
  litWholeMarks,
  PriceFreeBadge,
  PriceTierMarks,
  type UnifiedRowPriceDisplay,
} from '@/components/new-chat/priceTierMarks';
import { priceTierOf } from '@/components/new-chat/unifiedModelSelection';
import { useGatewayModelPricing, useReferenceModelPricing } from '@/hooks/useModelPricing';
import { formatModelPriceAmount, modelPriceDiscountLabelValues } from '@/lib/modelPriceFormat';
import { resolveModelPricePresentation } from '@/lib/modelPricePresentation';
import { MANAGED_OLLAMA_PROVIDER_ID } from '../../../shared/localModelRuntime';
import {
  classifyModel,
  CATEGORY_LABEL_KEY,
  type ModelCategory,
} from '@/components/new-chat/sourceSwitch';
import {
  isModelEnabled,
  setModelVisibilities,
  resetModelVisibilities,
  useModelVisibilityVersion,
} from '@/state/modelVisibilityPrefs';
import {
  getProviderModelPresentationPrefs,
  resetProviderModelOrder,
  setProviderGroupHidden,
  setProviderGroupModelOrder,
  setProviderGroupOrder,
  useProviderModelPresentationPrefsVersion,
} from '@/state/providerModelPresentationPrefs';
import {
  isGroupedPresentationProvider,
  OTHER_GROUP_KEY,
  reorderListItem,
  selectEffectiveModels,
} from '../../../shared/providerModelPresentation';
import { LocalPackagingTag } from './LocalPackagingTag';
import { getModelEngineOverride, useModelEnginePrefsVersion } from '@/state/modelEnginePrefs';
import { getProviderModelEffort, getProviderModelFast, getProviderModelThinking, useProviderModelMemoryVersion } from '@/state/providerModelMemory';
import { ModelAdvancedDrawer } from './ModelAdvancedDrawer';
import { useModelSettingsSource } from './modelSettingsSource';
import {
  groupModelsForManagement,
  modelEffortSelection,
  MANAGEMENT_KIND_ORDER,
  modelBrand,
  rememberedModelEffort,
  sortModelsForManagement,
  type ManagementKind,
  type ManagementView,
} from './modelManagementPresentation';

import {
  isAgentSelectableModel,
  modelSupplierLabel,
  pickRecommendedAgent,
  nativeModelAgents,
  resolveModelIconKind,
  markedSelectionAliasGroups, type SelectionAliasPreferences,
} from '@cindy/model-providers';
import type { AgentKind, CatalogModel, ProviderView } from '@cindy/model-providers';
import { modelCompactionTarget } from '../../../shared/modelContextLimit';

const MODEL_FACT_CLASS = 'hidden shrink-0 text-right text-12 tabular-nums text-[var(--text-secondary)]';
const MODEL_FACT_HEAD_CLASS = 'whitespace-nowrap text-11 font-medium text-[var(--text-tertiary)]';

const AGENT_LABEL: Record<AgentKind, string> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  pi: 'Pi',
};

const COLLAPSE_STORAGE_KEY = 'xdt:modelListCollapsedGroups:v3';
const LEGACY_COLLAPSE_STORAGE_KEY = 'xdt:modelListCollapsedGroups:v2';
const LEGACY_V1_COLLAPSE_STORAGE_KEY = 'xdt:modelListCollapsedGroups:v1';
const DISABLED_GROUP_KEY = '__disabled';
const HIDDEN_GROUP_KEY = '__hidden';
const CAPABILITY_CATEGORIES = new Set<ModelCategory>([
  'image',
  'video',
  'audio',
  'tts',
  'stt',
  'realtime',
  'embedding',
  'decision',
  'rerank',
  'compression',
  'other',
]);
const DEFAULT_COLLAPSED_CATEGORIES = CAPABILITY_CATEGORIES;

function defaultCollapsedFor(key: string): boolean {
  if (key === DISABLED_GROUP_KEY) return false;
  if (key === HIDDEN_GROUP_KEY) return false;
  return DEFAULT_COLLAPSED_CATEGORIES.has(key.split(':', 1)[0] as ModelCategory);
}

function readCollapsedMap(key: string): Record<string, boolean> | null {
  const raw = window.localStorage.getItem(key);
  const parsed: unknown = raw ? JSON.parse(raw) : null;
  return parsed && typeof parsed === 'object' ? (parsed as Record<string, boolean>) : null;
}

export function loadCollapsedMap(): Record<string, boolean> {
  try {
    const current = readCollapsedMap(COLLAPSE_STORAGE_KEY);
    if (current) return current;
    const legacyV2 = readCollapsedMap(LEGACY_COLLAPSE_STORAGE_KEY);
    if (legacyV2) {
      const next: Record<string, boolean> = {};
      for (const [key, value] of Object.entries(legacyV2)) {
        next[key === 'non-chat' ? 'other' : key === 'other' ? 'ungrouped' : key] = value;
      }
      return next;
    }
    return readCollapsedMap(LEGACY_V1_COLLAPSE_STORAGE_KEY) ?? {};
  } catch {
    return {};
  }
}

export interface UnionModelRow {
  aliasRows?: readonly UnionModelRow[];
  byokOnlyModel?: CatalogModel;
  id: string;
  name: string;
  byAgent: Partial<Record<AgentKind, CatalogModel>>;
  avail: AgentKind[];
}

function canonicalModelKey(provider: ProviderView, agent: AgentKind, id: string): string {
  return modelCompactionTarget(provider, agent, id).modelId;
}

function rowSettings(row: UnionModelRow, provider: ProviderView, getEffort: typeof getProviderModelEffort) {
  const userProvider = provider.source === 'user';
  const windows = new Set<number | null>();
  for (const member of row.aliasRows ?? [row]) {
    for (const agent of member.avail) {
      const model = member.byAgent[agent];
      if (!model || !isAgentSelectableModel(model, { userProvider })) continue;
      const limit = model.contextWindowOverride ?? model.contextWindow;
      windows.add(Number.isFinite(limit) && limit > 0 ? limit : null);
    }
  }
  const entries = row.avail.flatMap(agent => {
    const model = row.byAgent[agent];
    if (!model || !isAgentSelectableModel(model, { userProvider })) return [];
    const saved = rememberedModelEffort(row.aliasRows, agent, model.id,
      (engine, modelId) => getEffort(engine, provider.id, modelId));
    return [{ agent, model, saved }];
  });
  return {
    windows: [...windows].map(limit => limit?.toLocaleString('en-US') ?? ''),
    ...modelEffortSelection(provider.id, entries),
  };
}

export function buildUnionRows(provider: ProviderView,
  aliasPreferences?: (agent: AgentKind, modelId: string) => SelectionAliasPreferences): UnionModelRow[] {
  const rows: UnionModelRow[] = [];
  const byKey = new Map<string, UnionModelRow>();
  for (const agent of provider.agents) {
    for (const m of provider.models[agent] ?? []) {
      const key = canonicalModelKey(provider, agent, m.id);
      const existing = byKey.get(key);
      if (existing) {
        if (!existing.byAgent[agent]) {
          existing.byAgent[agent] = m;
          existing.avail.push(agent);
        }
      } else {
        const row: UnionModelRow = {
          id: key,
          name: m.name,
          byAgent: { [agent]: m },
          avail: [agent],
        };
        byKey.set(key, row);
        rows.push(row);
      }
    }
  }
  const realIds = new Set<string>();
  for (const row of rows) {
    for (const a of row.avail) {
      const m = row.byAgent[a];
      if (m) realIds.add(m.id);
    }
  }
  const anchorAgent = provider.agents[0] ?? 'claude-code';
  const media: Array<{
    id: string;
    name: string;
    disabled?: boolean;
    availability?: CatalogModel['availability'];
    group: 'image' | 'video' | 'embedding' | 'audio' | 'tts' | 'stt' | 'realtime' | 'decision' | 'rerank';
    displayPricing?: CatalogModel['displayPricing'];
    currency?: CatalogModel['currency'];
    costDiscount?: number;
    mode?: string;
    modalities?: CatalogModel['modalities'];
    defaultEnabled?: boolean;
  }> = [
    ...(provider.evaluationModels ?? []).map(m => ({ ...m, group: m.mode === 'rerank' ? 'rerank' as const : 'decision' as const })),
    ...(provider.imageModels ?? []).map((m) => ({ ...m, group: 'image' as const })),
    ...(provider.videoModels ?? []).map((m) => ({ ...m, group: 'video' as const })),
    ...(provider.audioModels ?? []).map((m) => ({
      ...m,
      group: (m.mode === 'audio_generation'
        ? 'audio'
        : m.mode === 'audio_transcription'
          ? 'stt'
          : m.mode === 'realtime'
            ? 'realtime'
            : 'tts') as 'audio' | 'stt' | 'realtime' | 'tts',
    })),
    ...(provider.embeddingModels ?? []).map((m) => ({ ...m, group: 'embedding' as const })),
  ];
  for (const m of media) {
    if (realIds.has(m.id) || byKey.has(m.id)) continue;
    const entry: CatalogModel = {
      ...(m.displayPricing && m.currency ? { displayPricing: m.displayPricing, currency: m.currency, costDiscount: m.costDiscount } : {}),
      id: m.id,
      name: m.name,
      contextWindow: 0,
      efforts: [],
      defaultEffort: null,
      group: m.group,
      mode:
        m.mode ??
        (m.group === 'image'
          ? 'image_generation'
          : m.group === 'video'
            ? 'video_generation'
            : 'embedding'),
      ...(m.modalities ? { modalities: m.modalities } : {}),
      ...(m.disabled === true ? { disabled: true } : {}),
      ...(m.availability !== undefined ? { availability: m.availability } : {}),
      ...(m.defaultEnabled !== undefined ? { defaultEnabled: m.defaultEnabled } : {}),
    };
    const row: UnionModelRow = {
      id: m.id,
      name: m.name,
      byAgent: { [anchorAgent]: entry },
      avail: [anchorAgent],
    };
    byKey.set(m.id, row);
    rows.push(row);
  }
  if (provider.source === 'organization' && provider.byokPluginEngine) {
    for (const model of provider.byokPluginModels ?? []) {
      if (realIds.has(model.id) || byKey.has(model.id)) continue;
      const row: UnionModelRow = { id: model.id, name: model.name, byAgent: {}, avail: [], byokOnlyModel: model };
      byKey.set(row.id, row);
      rows.push(row);
    }
  }
  if (!aliasPreferences) return rows;
  const groups = markedSelectionAliasGroups(provider, aliasPreferences);
  const emitted = new Set<string>();
  return rows.flatMap((row) => {
    if (row.byokOnlyModel) return [row];
    const group = groups.find((g) => Object.values(g.members).some((models) => models?.some((m) => m.id === row.id)));
    if (!group) return [row];
    if (emitted.has(group.keyModelId)) return [];
    emitted.add(group.keyModelId);
    const aliasRows = rows.filter((candidate) => Object.values(group.members).some((models) => models?.some((m) => m.id === candidate.id)));
    if (aliasRows.length < 2) return aliasRows;
    const preferred = aliasRows.find((r) => r.id === group.keyModelId) ?? aliasRows[0];
    const byAgent: UnionModelRow['byAgent'] = {};
    for (const agent of provider.agents) byAgent[agent] = preferred.byAgent[agent] ?? aliasRows.find((r) => r.byAgent[agent])?.byAgent[agent];
    return [{ ...preferred, id: group.keyModelId, aliasRows, byAgent,
      avail: provider.agents.filter((agent) => byAgent[agent]) }];
  });
}

function rowHasVisibilitySwitch(row: UnionModelRow, userProvider: boolean): boolean {
  if (!isCapabilityRow(row, userProvider)) return true;
  return managementKindsOfRow(row, userProvider).some(
    (kind) => kind === 'image' || kind === 'video' || kind === 'tts' || kind === 'decision' || kind === 'rerank',
  );
}

export function canWriteModelVisibility(options: {
  connected: boolean;
  suspended?: boolean;
  mediaRow: boolean;
  mediaReady: boolean;
}): boolean {
  if (options.suspended) return false;
  if (options.mediaRow) return options.mediaReady;
  return options.connected;
}

function rowEnabled(
  providerId: string,
  row: UnionModelRow,
  agent: AgentKind,
  userProvider: boolean,
  enabled: typeof isModelEnabled = isModelEnabled,
): boolean | null {
  const m = row.byAgent[agent];
  if (!m) return null;
  if (isAgentSelectableModel(m, { userProvider }) || rowHasVisibilitySwitch(row, userProvider)) {
    return enabled(agent, providerId, m);
  }
  return null;
}

export function isRowDisabled(row: UnionModelRow): boolean {
  return row.byokOnlyModel?.disabled === true || row.avail.some((a) => row.byAgent[a]?.disabled === true);
}

export function isRowPaymentRequired(row: UnionModelRow): boolean {
  return row.byokOnlyModel?.availability === 'requires_payment' || row.avail.some((agent) => row.byAgent[agent]?.availability === 'requires_payment');
}

function isRowUpstreamApplicationRequired(row: UnionModelRow): boolean {
  if (row.byokOnlyModel) {
    return row.byokOnlyModel.availability === 'requires_payment' && !!row.byokOnlyModel.upstreamAccess;
  }
  return row.avail.some((agent) => {
    const model = row.byAgent[agent];
    return model?.availability === 'requires_payment' && !!model.upstreamAccess;
  });
}

export function hasPaymentRequiredDisabledRow(
  rows: readonly UnionModelRow[],
  isDisabled: (row: UnionModelRow) => boolean = isRowDisabled,
): boolean {
  return rows.some((row) => isDisabled(row) && isRowPaymentRequired(row));
}

export function isCapabilityRow(row: UnionModelRow, userProvider: boolean): boolean {
  return (
    row.avail.length > 0 &&
    row.avail.every((agent) => {
      const model = row.byAgent[agent];
      return !model || !isAgentSelectableModel(model, { userProvider });
    })
  );
}

export function modelVisibilityTargets(
  provider: ProviderView,
  row: UnionModelRow,
  enabled: boolean,
) {
  if (row.aliasRows) return row.aliasRows.flatMap((member) => member.avail.flatMap((agent) =>
    member.byAgent[agent] ? [{ agent, modelId: member.byAgent[agent]!.id }] : []));
  const userProvider = provider.source === 'user';
  if (rowHasVisibilitySwitch(row, userProvider) && isCapabilityRow(row, userProvider)) {
    return row.avail.flatMap((agent) => {
      const model = row.byAgent[agent];
      return model ? [{ agent, modelId: model.id }] : [];
    });
  }
  if (!enabled)
    return row.avail.flatMap((agent) => {
      const model = row.byAgent[agent];
      return model && isAgentSelectableModel(model, { userProvider })
        ? [{ agent, modelId: model.id }]
        : [];
    });
  const usable = row.avail.filter((agent) => {
    const model = row.byAgent[agent];
    return (
      model &&
      isAgentSelectableModel(model, { userProvider: provider.source === 'user' }) &&
      !model.disabled &&
      model.status !== 'retired' &&
      model.availability !== 'requires_payment'
    );
  });
  const native = nativeModelAgents(provider, row.byAgent).filter((agent) => usable.includes(agent));
  if (native.length) return native.map((agent) => ({ agent, modelId: row.byAgent[agent]!.id }));
  const defaults = usable.filter((agent) => row.byAgent[agent]?.defaultEnabled !== false);
  const agent = pickRecommendedAgent(provider, row.id, defaults.length ? defaults : usable);
  const model = agent ? row.byAgent[agent] : undefined;
  return agent && model ? [{ agent, modelId: model.id }] : [];
}

function rowAnyEnabled(
  providerId: string,
  row: UnionModelRow,
  userProvider: boolean,
  enabled: typeof isModelEnabled = isModelEnabled,
): boolean {
  return row.avail.some((a) => rowEnabled(providerId, row, a, userProvider, enabled) === true);
}

function rowModelIds(row: UnionModelRow): string[] {
  if (row.byokOnlyModel) return [row.byokOnlyModel.id];
  if (row.aliasRows) return [...new Set(row.aliasRows.flatMap(rowModelIds))];
  const ids = new Set<string>();
  for (const a of row.avail) {
    const m = row.byAgent[a];
    if (m) ids.add(m.id);
  }
  return [...ids];
}

function rowCategory(row: UnionModelRow): ModelCategory {
  const rep = row.byokOnlyModel ?? row.byAgent[row.avail[0]];
  return rep ? classifyModel(rep) : 'ungrouped';
}

function sortRowsForManagement(rows: readonly UnionModelRow[]): UnionModelRow[] {
  return sortModelsForManagement(
    rows.map((row) => ({
      id: row.id,
      name: row.name,
      sortOrder: row.byAgent[row.avail[0]]?.sortOrder,
      row,
    })),
  ).map(({ row }) => row);
}

export function managementKindsOfRow(row: UnionModelRow, userProvider: boolean): ManagementKind[] {
  if (row.byokOnlyModel) return ['chat'];
  const kinds = new Set<ManagementKind>();
  for (const agent of row.avail) {
    const model = row.byAgent[agent];
    if (!model) continue;
    const category = classifyModel(model);
    kinds.add(
      isAgentSelectableModel(model, { userProvider })
        ? 'chat'
        : CAPABILITY_CATEGORIES.has(category)
          ? (category as ManagementKind)
          : 'other',
    );
  }
  return MANAGEMENT_KIND_ORDER.filter((kind) => kinds.has(kind));
}

export function managementKindOfRow(row: UnionModelRow, userProvider: boolean): ManagementKind {
  return managementKindsOfRow(row, userProvider)[0] ?? 'other';
}

export function UnifiedModelList({
  provider,
  onRefresh,
  onAddSpeechModels,
  onAddRealtimeModels,
  refreshing,
  refreshDisabled,
  refreshIdleLabel,
  emptyMessage,
  compactWhenEmpty,
  compact,
  focusModelId,
  focusAgent,
  visibilityControls: offersVisibilityControls = true,
  readOnly = false,
  modelPanel: offersModelPanel = true,
}: {
  provider: ProviderView;
  onRefresh?: () => void;
  onAddSpeechModels?: () => void;
  onAddRealtimeModels?: () => void;
  refreshing?: boolean;
  refreshDisabled?: boolean;
  refreshIdleLabel?: string;
  emptyMessage?: string;
  compactWhenEmpty?: boolean;
  compact?: boolean;
  focusModelId?: string;
  focusAgent?: AgentKind;
  visibilityControls?: boolean;
  readOnly?: boolean;
  modelPanel?: boolean;
}) {
  const { t } = useTranslation();
  const visibilityControls = offersVisibilityControls && !readOnly;
  const modelPanel = offersModelPanel && !readOnly;
  const source = useModelSettingsSource();
  const { confirm } = useConfirmDialog();
  const [query, setQuery] = useState('');
  const [managementView, setManagementView] = useState<ManagementView>('brand');
  const [collapsedMap, setCollapsedMap] = useState<Record<string, boolean>>(loadCollapsedMap);
  const [pendingDisabled, setPendingDisabled] = useState<Record<string, boolean>>({});
  const [advancedRow, setAdvancedRow] = useState<UnionModelRow | null>(null);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const openAdvanced = (row: UnionModelRow) => {
    setAdvancedRow(row);
    setAdvancedOpen(true);
  };
  const [kindFilter, setKindFilter] = useState<ModelCategory | 'chat' | 'all'>('all');
  const previousProvider = useRef(provider);
  useEffect(() => {
    if (previousProvider.current !== provider) {
      previousProvider.current = provider;
      setPendingDisabled({});
    }
  }, [provider]);

  const gatewayPricing = useGatewayModelPricing();
  const referencePricing = useReferenceModelPricing();
  const providersForPricing = useMemo(() => [provider], [provider]);
  const pricePresentationOf = useCallback(
    (agent: AgentKind | null, model: CatalogModel) =>
      resolveModelPricePresentation({
        providerId: provider.id,
        modelId: model.id,
        agent,
        providers: providersForPricing,
        gatewayPricing,
        referencePricing,
      }),
    [gatewayPricing, provider.id, providersForPricing, referencePricing],
  );

  const rowPriceDisplay = useCallback(
    (row: UnionModelRow): UnifiedRowPriceDisplay | null => {
      const agent = row.byokOnlyModel ? null : row.avail[0];
      const model = row.byokOnlyModel ?? (agent ? row.byAgent[agent] : undefined);
      if (!model) return null;
      const price = pricePresentationOf(agent, model);
      const subscriptionRow =
        provider.access?.kind === 'subscription' &&
        (price === null ||
          price.kind !== 'priced' ||
          price.current.source === 'subscription-reference');
      if (subscriptionRow) return null;
      if (price?.kind === 'free') return { kind: 'free' };
      if (price?.kind !== 'priced') return null;
      const basis = price.original ?? price.current;
      const discount = row.byokOnlyModel?.costDiscount ?? price.discount ?? 0;
      const discounted = discount > 0 && discount < 1;
      const basisOutput = row.byokOnlyModel && !price.original && discounted
        ? basis.outputPerMtok / (1 - discount)
        : basis.outputPerMtok;
      const discountPct = Math.round(discount * 100);
      return {
        kind: 'tier',
        tier: priceTierOf(basisOutput, basis.currency),
        symbol: basis.currency === 'CNY' ? '¥' : '$',
        ...(discountPct > 0 && discountPct < 100
          ? {
              discountPct,
              paidPct: 100 - discountPct,
              title: t(
                'newChat.modelSelector.pricing.discount',
                modelPriceDiscountLabelValues(discount),
              ),
            }
          : {}),
      };
    },
    [pricePresentationOf, provider.access?.kind, t],
  );

  const isCollapsed = useCallback(
    (key: string) => collapsedMap[key] ?? defaultCollapsedFor(key),
    [collapsedMap],
  );
  const toggleCollapsed = useCallback((key: string) => {
    setCollapsedMap((prev) => {
      const defaultCollapsed = defaultCollapsedFor(key);
      const cur = prev[key] ?? defaultCollapsed;
      const newVal = !cur;
      const next = { ...prev };
      if (newVal === defaultCollapsed) {
        delete next[key];
      } else {
        next[key] = newVal;
      }
      try {
        window.localStorage.setItem(COLLAPSE_STORAGE_KEY, JSON.stringify(next));
      } catch {
      }
      return next;
    });
  }, []);
  const localVisibilityVersion = useModelVisibilityVersion();
  const visibilityVersion = source ? source.visibilityVersion : localVisibilityVersion;
  const presentationPrefsVersion = useProviderModelPresentationPrefsVersion();
  const isGroupedProvider = useMemo(
    () => !source && isGroupedPresentationProvider(provider),
    [provider, source],
  );
  const presentationPrefs = useMemo(
    () => (isGroupedProvider ? getProviderModelPresentationPrefs(provider.id) : undefined),
    [isGroupedProvider, provider.id, presentationPrefsVersion],
  );
  const [visibilityFilter, setVisibilityFilter] = useState<'all' | 'shown' | 'checked'>('all');
  const [dragGroupKey, setDragGroupKey] = useState<string | null>(null);
  const [dragModel, setDragModel] = useState<{ groupKey: string; modelId: string } | null>(null);
  const aliasEngineVersion = useModelEnginePrefsVersion(!source);
  const aliasMemoryVersion = useProviderModelMemoryVersion(!source);
  const isEnabled = source?.isModelEnabled ?? isModelEnabled;
  const writeModelDisable = useCallback(
    (input: Parameters<Window['electronAPI']['maker']['setModelDisable']>[0]) =>
      source ? source.setModelDisable(input) : window.electronAPI.maker.setModelDisable(input),
    [source],
  );
  const localModels = provider.id === MANAGED_OLLAMA_PROVIDER_ID && !source;

  const selectionAvailable = provider.connected && !provider.suspended;
  const multiAgent = provider.agents.length > 1;
  const unionRows = useMemo(() => buildUnionRows(provider, (agent, modelId) => source ? {
    customPrice: (() => { const model = provider.models[agent]!.find((m) => m.id === modelId)!;
      const p = pricePresentationOf(agent, model); return p?.kind === 'priced' && p.current.source === 'user-override'; })(),
    effort: source.getEffort(agent, provider.id, modelId),
    visible: isEnabled(agent, provider.id, provider.models[agent]!.find((m) => m.id === modelId)!),
  } : ({
    engine: getModelEngineOverride(provider.id, modelId),
    customThinking: getProviderModelThinking(agent, provider.id, modelId) !== undefined,
    customPrice: (() => { const model = provider.models[agent]!.find((m) => m.id === modelId)!;
      const p = pricePresentationOf(agent, model); return p?.kind === 'priced' && p.current.source === 'user-override'; })(),
    effort: getProviderModelEffort(agent, provider.id, modelId),
    fast: getProviderModelFast(agent, provider.id, modelId),
    visible: isEnabled(agent, provider.id, provider.models[agent]!.find((m) => m.id === modelId)!),
  })), [provider, visibilityVersion, aliasEngineVersion, aliasMemoryVersion, pricePresentationOf, source, isEnabled]);
  const currentAdvancedRow = unionRows.find((row) => row.id === advancedRow?.id ||
    row.aliasRows?.some((member) => member.id === advancedRow?.id)) ?? advancedRow;

  const rowDisabledEffective = useCallback(
    (row: UnionModelRow) => pendingDisabled[row.id] ?? isRowDisabled(row),
    [pendingDisabled],
  );
  const rowState = useCallback(
    (row: UnionModelRow) =>
      modelManagementState(provider, {
        ids: rowModelIds(row),
        capability: isCapabilityRow(row, provider.source === 'user'),
        savedSelected: Boolean(row.byokOnlyModel) || rowAnyEnabled(provider.id, row, provider.source === 'user', isEnabled),
        disabled: rowDisabledEffective(row),
        paymentRequired: isRowPaymentRequired(row),
      }),
    [provider, rowDisabledEffective, visibilityVersion, isEnabled],
  );
  const focusedRow = useMemo(() => {
    if (!focusModelId) return null;
    return (
      unionRows.find((row) => {
        if (row.aliasRows?.some((m) => m.avail.some((a) => (!focusAgent || a === focusAgent) && m.byAgent[a]?.id === focusModelId))) return true;
        if (focusAgent) return row.byAgent[focusAgent]?.id === focusModelId;
        if (row.byokOnlyModel) return row.id === focusModelId;
        return row.avail.some((agent) => row.byAgent[agent]?.id === focusModelId);
      }) ?? null
    );
  }, [focusAgent, focusModelId, unionRows]);
  useEffect(() => {
    if (!focusedRow) return;
    setQuery('');
    setKindFilter('all');
  }, [focusedRow]);
  const focusRowRef = useCallback((node: HTMLDivElement | null) => {
    if (!node) return;
    node.focus({ preventScroll: true });
    if (typeof node.scrollIntoView === 'function') {
      node.scrollIntoView({ block: 'center' });
    }
  }, []);
  const hasLockedDisabledRow = useMemo(
    () => hasPaymentRequiredDisabledRow(unionRows, rowDisabledEffective),
    [unionRows, rowDisabledEffective],
  );

  const canReenableRow = useCallback(
    (row: UnionModelRow) =>
      isCapabilityRow(row, provider.source === 'user') ? !provider.suspended : selectionAvailable,
    [provider.source, provider.suspended, selectionAvailable],
  );

  const setRowDisabled = useCallback(
    (row: UnionModelRow, disabled: boolean) => {
      if (!disabled && !canReenableRow(row)) return Promise.resolve(false);
      setPendingDisabled((prev) => ({ ...prev, [row.id]: disabled }));
      return writeModelDisable({
        kind: 'model',
        providerId: provider.id,
        modelIds: rowModelIds(row),
        disabled,
      })
        .then(() => true)
        .catch(() => {
          setPendingDisabled((prev) => {
            if (prev[row.id] !== disabled) return prev;
            const next = { ...prev };
            delete next[row.id];
            return next;
          });
          toast.error(t('settings.providers.models.accessWriteFailed'));
          return false;
        });
    },
    [provider.id, canReenableRow, t, writeModelDisable],
  );

  const deleteInstalledModel = useCallback(
    async (row: UnionModelRow) => {
      const ok = await confirm({
        title: t('settings.providers.local.deleteModelConfirmTitle', {
          name: localizedModelName(row.name, t),
        }),
        description: t('settings.providers.local.deleteModelConfirmBody', {
          name: localizedModelName(row.name, t),
        }),
        confirmText: t('settings.providers.local.deleteModelConfirm'),
        cancelText: t('settings.providers.custom.deleteConfirm.cancel'),
        confirmVariant: 'destructive',
      });
      if (!ok) return;
      try {
        await window.electronAPI.maker.localModelDelete(row.id);
        toast.success(
          t('settings.providers.local.deleteModelDone', { name: localizedModelName(row.name, t) }),
        );
      } catch {
        toast.error(t('settings.providers.local.deleteModelFailed'));
      }
    },
    [confirm, t],
  );

  const resetDisableOverrides = useCallback(() => {
    if (!selectionAvailable || hasLockedDisabledRow) return;
    const rows = unionRows.filter((r) => pendingDisabled[r.id] ?? isRowDisabled(r));
    setPendingDisabled((prev) => {
      const next = { ...prev };
      for (const r of rows) next[r.id] = false;
      return next;
    });
    void writeModelDisable({ kind: 'reset', providerId: provider.id }).catch(() => {
      setPendingDisabled((prev) => {
        const next = { ...prev };
        for (const r of rows) {
          if (next[r.id] === false) delete next[r.id];
        }
        return next;
      });
      toast.error(t('settings.providers.models.accessWriteFailed'));
    });
  }, [
    hasLockedDisabledRow,
    unionRows,
    pendingDisabled,
    provider.id,
    selectionAvailable,
    t,
    writeModelDisable,
  ]);

  const kindOf = useCallback(
    (row: UnionModelRow): ManagementKind => {
      return managementKindOfRow(row, provider.source === 'user');
    },
    [provider.source],
  );
  const presentCategories = useMemo(() => {
    const present = new Set<ModelCategory | 'chat'>();
    for (const row of unionRows) {
      const rep = row.byokOnlyModel ?? row.byAgent[row.avail[0]];
      if (rep)
        for (const kind of managementKindsOfRow(row, provider.source === 'user')) present.add(kind);
    }
    return MANAGEMENT_KIND_ORDER.filter((kind) => present.has(kind));
  }, [kindOf, unionRows, provider.source]);
  const showKindFilter = presentCategories.length > 1;

  const { groups, groupedSections, hasOrderOverride, hiddenRows, disabledRows } = useMemo(() => {
    const q = query.trim().toLowerCase();
    const matchesRow = (r: UnionModelRow): boolean => {
      if (matchesModelName(r, q, t) || r.aliasRows?.some((m) => matchesModelName(m, q, t))) {
        return true;
      }
      const rep = r.byokOnlyModel ?? r.byAgent[r.avail[0]];
      const supplierId = rep?.discoveredSource?.providerId?.toLowerCase();
      const supplierLabel = modelSupplierLabel(rep?.discoveredSource)?.toLowerCase();
      return Boolean(
        (supplierId && supplierId.includes(q)) || (supplierLabel && supplierLabel.includes(q)),
      );
    };
    const searched = q ? unionRows.filter(matchesRow) : unionRows;
    const matched =
      showKindFilter && kindFilter !== 'all'
        ? searched.filter((r) =>
            managementKindsOfRow(r, provider.source === 'user').includes(
              kindFilter as ManagementKind,
            ),
          )
        : searched;
    const capabilityRow = (r: UnionModelRow) => isCapabilityRow(r, provider.source === 'user');
    const active = matched.filter((r) => capabilityRow(r) || !rowDisabledEffective(r));
    const disabled = matched.filter((r) => !capabilityRow(r) && rowDisabledEffective(r));

    if (isGroupedProvider) {
      const effective = selectEffectiveModels({
        items: active,
        getModel: (r) => r.byokOnlyModel ?? r.byAgent[r.avail[0]]!,
        prefs: presentationPrefs,
        isItemIndividuallyEnabled: (r) =>
          capabilityRow(r) ? !rowDisabledEffective(r) : rowState(r).selected,
      });
      const filteredSections = effective.groups
        .map((group) => {
          const rows =
            visibilityFilter === 'all'
              ? group.models
              : visibilityFilter === 'shown'
                ? group.groupHidden
                  ? []
                  : group.models.filter((r) => capabilityRow(r) || rowState(r).selected)
                : group.models.filter((r) => capabilityRow(r) || rowState(r).selected);
          return {
            ...group,
            rows,
            allModelIds: group.models.map((r) => r.id),
          };
        })
        .filter((group) => group.rows.length > 0 || visibilityFilter === 'all');

      return {
        groups: [],
        groupedSections: filteredSections,
        hasOrderOverride: effective.hasOrderOverride,
        hiddenRows: [],
        disabledRows: sortRowsForManagement(disabled),
      };
    }

    const sinkHidden = (r: UnionModelRow) => !r.byokOnlyModel && !capabilityRow(r) && rowState(r).hidden;
    const hidden = active.filter(sinkHidden);
    const shown = active.filter((r) => !sinkHidden(r));
    const repByRow = new Map<string, UnionModelRow>();
    const reps: CatalogModel[] = [];
    for (const r of shown) {
      const rep = r.byokOnlyModel ?? r.byAgent[r.avail[0]];
      if (!rep) continue;
      repByRow.set(rep.id, r);
      reps.push(rep);
    }
    return {
      groups: groupModelsForManagement(reps, managementView, (model) =>
        showKindFilter && kindFilter !== 'all'
          ? (kindFilter as ManagementKind)
          : kindOf(repByRow.get(model.id)!),
      ).map((g) => ({
        key: g.key,
        kind: g.kind,
        brand: g.brand,
        rows: g.models.map((m) => repByRow.get(m.id)).filter((r): r is UnionModelRow => !!r),
      })),
      groupedSections: [],
      hasOrderOverride: false,
      hiddenRows: sortRowsForManagement(hidden),
      disabledRows: sortRowsForManagement(disabled),
    };
  }, [
    unionRows,
    managementView,
    t,
    query,
    rowDisabledEffective,
    rowState,
    showKindFilter,
    kindFilter,
    kindOf,
    provider.id,
    provider.source,
    visibilityVersion,
    isGroupedProvider,
    presentationPrefs,
    visibilityFilter,
  ]);
  useEffect(() => {
    if (!focusedRow) return;
    const groupKey = rowDisabledEffective(focusedRow)
      ? DISABLED_GROUP_KEY
      : hiddenRows.some((row) => row.id === focusedRow.id)
        ? HIDDEN_GROUP_KEY
        : isGroupedProvider
          ? groupedSections.find((group) => group.rows.some((row) => row.id === focusedRow.id))?.groupKey
          : groups.find((group) => group.rows.some((row) => row.id === focusedRow.id))?.key;
    if (!groupKey) return;
    setCollapsedMap((previous) =>
      previous[groupKey] === false ? previous : { ...previous, [groupKey]: false },
    );
  }, [focusedRow, groups, groupedSections, hiddenRows, isGroupedProvider, rowDisabledEffective]);
  const showGroupHeaders = groups.length > 1;
  const showSearch = isGroupedProvider ? unionRows.length > 0 : unionRows.length > 8;
  const disabledGroupOverrideCount = useMemo(() => {
    const capabilityIds = new Set<string>();
    const collect = (row: UnionModelRow) => {
      if (row.aliasRows) return row.aliasRows.forEach(collect);
      for (const agent of row.avail) {
        const model = row.byAgent[agent];
        if (model?.disabled === true) capabilityIds.add(model.id);
      }
    };
    for (const row of unionRows) {
      if (isCapabilityRow(row, provider.source === 'user')) collect(row);
    }
    return Math.max(0, (provider.disableOverrideCount ?? 0) - capabilityIds.size);
  }, [unionRows, provider.disableOverrideCount, provider.source]);

  const selectableRows = unionRows.filter(
    (row) =>
      !row.byokOnlyModel &&
      !isCapabilityRow(row, provider.source === 'user') &&
      !isRowPaymentRequired(row) &&
      !rowDisabledEffective(row),
  );
  const userProvider = provider.source === 'user';
  const writableRows = selectableRows.filter((row) =>
    canWriteModelVisibility({
      connected: provider.connected,
      suspended: provider.suspended,
      mediaRow: isCapabilityRow(row, userProvider) && rowHasVisibilitySwitch(row, userProvider),
      mediaReady: rowState(row).canSelect,
    }),
  );
  const visibilityWriteAvailable = writableRows.length > 0;
  const selectedCount = writableRows.filter((row) => rowState(row).selected).length;
  const refreshLabel = refreshing
    ? t('settings.providers.models.refreshingAria')
    : (refreshIdleLabel ?? t('settings.providers.models.refreshAria'));
  const showVisibilityWriteFailure = useCallback(() => {
    toast.error(t('settings.providers.models.visibilityWriteFailed'));
  }, [t]);

  const toggleRow = useCallback(
    async (row: UnionModelRow) => {
      const userProvider = provider.source === 'user';
      if (
        !canWriteModelVisibility({
          connected: provider.connected,
          suspended: provider.suspended,
          mediaRow: isCapabilityRow(row, userProvider) && rowHasVisibilitySwitch(row, userProvider),
          mediaReady: rowState(row).canSelect,
        })
      ) {
        return;
      }
      const next = !rowAnyEnabled(provider.id, row, userProvider, isEnabled);
      const targets = modelVisibilityTargets(provider, row, next);
      const write = source?.setModelVisibilities ?? setModelVisibilities;
      if ((await write(provider.id, targets, next)) === false) {
        showVisibilityWriteFailure();
      }
    },
    [provider, rowState, showVisibilityWriteFailure, isEnabled, source],
  );

  const capabilityRowOn = useCallback(
    (row: UnionModelRow): boolean => {
      const userProvider = provider.source === 'user';
      if (rowDisabledEffective(row)) return false;
      return rowHasVisibilitySwitch(row, userProvider)
        ? rowAnyEnabled(provider.id, row, userProvider, isEnabled)
        : true;
    },
    [provider.id, provider.source, rowDisabledEffective, visibilityVersion, isEnabled],
  );
  const toggleCapabilityRow = useCallback(
    async (row: UnionModelRow) => {
      const userProvider = provider.source === 'user';
      if (capabilityRowOn(row)) {
        await setRowDisabled(row, true);
        return;
      }
      if (rowDisabledEffective(row) && !(await setRowDisabled(row, false))) return;
      if (rowHasVisibilitySwitch(row, userProvider) && !rowAnyEnabled(provider.id, row, userProvider, isEnabled)) {
        const targets = modelVisibilityTargets(provider, row, true);
        const write = source?.setModelVisibilities ?? setModelVisibilities;
        if ((await write(provider.id, targets, true)) === false) {
          showVisibilityWriteFailure();
        }
      }
    },
    [capabilityRowOn, provider, rowDisabledEffective, setRowDisabled, showVisibilityWriteFailure, isEnabled, source],
  );

  const handleBulk = async (action: 'show' | 'hide' | 'reset') => {
    if (!visibilityWriteAvailable) return;
    const next = action === 'show';
    const rows = next
      ? writableRows.filter(
          (row) => !rowAnyEnabled(provider.id, row, provider.source === 'user', isEnabled),
        )
      : writableRows;
    const targets = rows.flatMap((row) => modelVisibilityTargets(provider, row, next));
    const success =
      action === 'reset'
        ? await (source?.resetModelVisibilities ?? resetModelVisibilities)(provider.id, targets)
        : await (source?.setModelVisibilities ?? setModelVisibilities)(provider.id, targets, next);
    if (!success) showVisibilityWriteFailure();
  };

  const rowAdvancedButton = (row: UnionModelRow) => !modelPanel ? null : (
    <Tip text={t('settings.providers.models.advanced.open')}>
      <Button
        data-settings-search-action="Open advanced settings for this model"
        type="button"
        variant="secondary"
        tone="quiet"
        size="xs"
        aria-label={t('settings.providers.models.advanced.openAria', {
          name: localizedModelName(row.name, t),
        })}
        onClick={() => openAdvanced(row)}
        className="w-6 px-0"
        style={{ color: 'var(--text-tertiary)' }}
      >
        <SlidersHorizontal size={14} />
      </Button>
    </Tip>
  );

  const renderModelName = (row: UnionModelRow, color: string) => {
    const rep = row.byokOnlyModel ?? row.byAgent[row.avail[0]]!;
    const absentFromAllRoutes = provider.source === 'user' && provider.auth.method === 'apiKey' &&
      (row.aliasRows ?? [row]).every(member => member.avail.every(agent =>
        member.byAgent[agent]?.userModelConfig?.missingUpstream === true,
      ));
    const label = localizedModelName(rep.name, t);
    const name = (
      <span className="min-w-0 truncate text-14 font-medium" style={{ color }} title={row.byokOnlyModel ? label : undefined}>
        {label}
      </span>
    );
    if (!absentFromAllRoutes) return name;
    return (
      <span className="flex min-w-0 flex-col">
        {name}
        <span className="break-words text-12 text-[var(--text-secondary)]">
          {t('settings.providers.models.withdrawn.rowStatus')}
        </span>
      </span>
    );
  };

  const facts = { priced: provider.access?.kind !== 'subscription' };
  const factHeader = (
    <div data-testid="model-facts-header" className="flex h-6 items-center gap-3 px-2 [container-type:inline-size]">
      <span className="min-w-0 flex-1" />
      <span className={cn(MODEL_FACT_CLASS, MODEL_FACT_HEAD_CLASS, 'w-[84px] [@container(min-width:520px)]:block')}>
        {t('settings.providers.models.advanced.contextLimit')}
      </span>
      {facts.priced && (
        <>
          <span title={t('settings.providers.models.advanced.perMtok')} className={cn(MODEL_FACT_CLASS, MODEL_FACT_HEAD_CLASS, 'w-[68px] [@container(min-width:680px)]:block')}>
            {t('settings.providers.models.advanced.price.input')}
          </span>
          <span title={t('settings.providers.models.advanced.perMtok')} className={cn(MODEL_FACT_CLASS, MODEL_FACT_HEAD_CLASS, 'w-[68px] [@container(min-width:680px)]:block')}>
            {t('settings.providers.models.advanced.price.output')}
          </span>
        </>
      )}
      <span className={cn(MODEL_FACT_CLASS, MODEL_FACT_HEAD_CLASS, 'w-[104px]', facts.priced ? '[@container(min-width:820px)]:block' : '[@container(min-width:620px)]:block')}>
        {t('newChat.modelSelector.effortLabel')}
      </span>
      <span aria-hidden className="w-6 shrink-0" />
      <span aria-hidden className="w-9 shrink-0" />
    </div>
  );

  const renderModelRow = (
    row: UnionModelRow,
    reorderContext?: {
      groupKey: string;
      modelIds: readonly string[];
      index: number;
      groupHidden: boolean;
      canReorder: boolean;
    },
  ) => {
    const rep = row.byokOnlyModel ?? row.byAgent[row.avail[0]]!;
    const capability = isCapabilityRow(row, provider.source === 'user');
    const state = rowState(row);
    const anyOn = state.selected;
    const brand = modelBrand(rep);
    const explicitIcon = resolveModelIconKind(rep.icon);
    const logoKind =
      isProviderConnectionIcon(provider.logoKind) ? provider.logoKind : explicitIcon === 'claude'
        ? 'anthropic'
        : explicitIcon === 'codex'
          ? 'openai'
          : explicitIcon === 'cindy'
            ? 'cindy'
            : brand?.logoKind;
    const paymentRequired = isRowPaymentRequired(row);
    const pluginModelDisabled = row.byokOnlyModel ? rowDisabledEffective(row) : false;
    const capabilityOn = capability && capabilityRowOn(row);
    const capabilityOff = capability && !capabilityOn && !paymentRequired;
    const missingAgents = provider.agents.filter((agent) => !row.avail.includes(agent));
    const capNote =
      !row.byokOnlyModel && !capability && multiAgent && missingAgents.length > 0
        ? t('settings.providers.models.capabilityNote', {
            agent: missingAgents.map((agent) => AGENT_LABEL[agent]).join(' / '),
          })
        : null;
    const rowDraggable = Boolean(reorderContext && reorderContext.canReorder && !readOnly);
    const moveModelInGroup = (delta: -1 | 1) => {
      if (!reorderContext) return;
      const targetIndex = reorderContext.index + delta;
      if (targetIndex < 0 || targetIndex >= reorderContext.modelIds.length) return;
      setProviderGroupModelOrder(
        provider.id,
        reorderContext.groupKey,
        reorderListItem(reorderContext.modelIds, reorderContext.index, targetIndex),
      );
    };
    return (
      <div
        key={row.id}
        ref={focusedRow?.id === row.id ? focusRowRef : undefined}
        tabIndex={focusedRow?.id === row.id ? -1 : undefined}
        data-deep-link-target={focusedRow?.id === row.id ? 'true' : undefined}
        data-model-row-id={row.id}
        draggable={rowDraggable}
        onDragStart={
          rowDraggable && reorderContext
            ? (event) => {
                event.stopPropagation();
                setDragModel({ groupKey: reorderContext.groupKey, modelId: row.id });
                event.dataTransfer.effectAllowed = 'move';
                event.dataTransfer.setData('text/plain', row.id);
              }
            : undefined
        }
        onDragOver={
          rowDraggable && reorderContext
            ? (event) => {
                if (dragModel?.groupKey !== reorderContext.groupKey) return;
                event.preventDefault();
                event.stopPropagation();
                event.dataTransfer.dropEffect = 'move';
              }
            : undefined
        }
        onDrop={
          rowDraggable && reorderContext
            ? (event) => {
                if (!dragModel || dragModel.groupKey !== reorderContext.groupKey) return;
                event.preventDefault();
                event.stopPropagation();
                const fromIndex = reorderContext.modelIds.indexOf(dragModel.modelId);
                const toIndex = reorderContext.modelIds.indexOf(row.id);
                setDragModel(null);
                if (fromIndex >= 0 && toIndex >= 0 && fromIndex !== toIndex) {
                  setProviderGroupModelOrder(
                    provider.id,
                    reorderContext.groupKey,
                    reorderListItem(reorderContext.modelIds, fromIndex, toIndex),
                  );
                }
              }
            : undefined
        }
        onDragEnd={rowDraggable ? () => setDragModel(null) : undefined}
        className={cn(
          focusedRow?.id === row.id && 'bg-[var(--surface-hover)] ring-2 ring-[var(--focus-ring)]',
          'group flex items-center gap-3 rounded-lg px-2 py-1.5 transition-colors hover:bg-[var(--settings-menu-bg-hover)] [container-type:inline-size]',
          (!state.ready && !capabilityOff) || reorderContext?.groupHidden ? 'opacity-55' : undefined,
        )}
      >
        {rowDraggable && reorderContext && (
          <span className="flex shrink-0 items-center gap-0.5 text-[var(--text-tertiary)]">
            <GripVertical size={13} className="cursor-grab opacity-60 group-hover:opacity-100" aria-hidden />
            <button
              type="button"
              disabled={reorderContext.index === 0}
              aria-label={t('settings.providers.models.groups.moveModelUpAria', {
                model: localizedModelName(row.name, t),
              })}
              onClick={() => moveModelInGroup(-1)}
              className="flex h-5 w-5 items-center justify-center rounded opacity-0 transition-opacity hover:bg-[var(--surface-hover)] focus-visible:opacity-100 disabled:pointer-events-none disabled:opacity-0 group-hover:opacity-100"
            >
              <ArrowUp size={11} />
            </button>
            <button
              type="button"
              disabled={reorderContext.index === reorderContext.modelIds.length - 1}
              aria-label={t('settings.providers.models.groups.moveModelDownAria', {
                model: localizedModelName(row.name, t),
              })}
              onClick={() => moveModelInGroup(1)}
              className="flex h-5 w-5 items-center justify-center rounded opacity-0 transition-opacity hover:bg-[var(--surface-hover)] focus-visible:opacity-100 disabled:pointer-events-none disabled:opacity-0 group-hover:opacity-100"
            >
              <ArrowDown size={11} />
            </button>
          </span>
        )}
        <span
          className="flex h-6 w-6 shrink-0 items-center justify-center text-[var(--text-secondary)]"
          aria-hidden="true"
        >
          {isProviderConnectionImage(provider.customIcon) ? (
            <CustomProviderIcon svg={provider.customIcon} size={19}>{null}</CustomProviderIcon>
          ) : logoKind ? (
            <ProviderLogoMark providerId={provider.id} routing={provider.routing} logoKind={logoKind} size={19} />
          ) : brand ? (
            <span className="text-13 font-semibold">{brand.label.slice(0, 1)}</span>
          ) : (
            <CustomProviderIcon svg={provider.customIcon} size={19}>
              <ProviderLogoMark providerId={provider.id} routing={provider.routing} logoKind={provider.logoKind} size={19} />
            </CustomProviderIcon>
          )}
        </span>
        {renderModelName(row, (capability ? capabilityOn && state.ready : state.ready && anyOn)
          ? 'var(--settings-section-title)' : 'var(--text-tertiary)')}
        {(() => {
          if (
            rep.displayPricing &&
            rep.currency &&
            !isAgentSelectableModel(rep, { userProvider: provider.source === 'user' })
          )
            return null;
          const display = rowPriceDisplay(row);
          if (!display) return null;
          if (display.kind === 'free') {
            return <PriceFreeBadge label={t('newChat.modelSelector.pricing.free')} />;
          }
          if (display.tier === undefined) return null;
          return (
            <PriceTierMarks
              priceDisplay={display}
              symbol={display.symbol ?? '$'}
              tier={display.tier}
              litOf={litWholeMarks}
              formatClipPct={(pct) => String(pct)}
              exposeLit={false}
            />
          );
        })()}
        {localModels && <LocalPackagingTag libraryName={row.id} />}
        {capNote && (
          <Tip text={capNote}>
            <button
              data-settings-search-action="Open model capability information"
              type="button"
              aria-label={capNote}
              onClick={modelPanel ? () => openAdvanced(row) : undefined}
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[var(--text-tertiary)] hover:bg-[var(--surface-chip)]"
            >
              <Info size={13} />
            </button>
          </Tip>
        )}
        <span className="min-w-0 flex-1" />
        {paymentRequired && !isRowUpstreamApplicationRequired(row) && (
          <span
            data-payment-required-unlock
            className="invisible shrink-0 select-none text-11 font-medium text-[var(--text-secondary)] group-hover:visible group-focus-within:visible"
          >
            {t('settings.providers.models.paymentUnlock')}
          </span>
        )}
        {paymentRequired && (
          <Badge data-payment-required-badge icon={<Lock size={11} />}>
            {t(
              isRowUpstreamApplicationRequired(row)
                ? 'settings.providers.models.upstreamApplicationRequired'
                : 'settings.providers.models.paymentRequired',
            )}
          </Badge>
        )}
        {!capability && (() => {
          const settings = row.byokOnlyModel ? {
            windows: [rep.contextWindow > 0 && Number.isFinite(rep.contextWindow) ? rep.contextWindow.toLocaleString('en-US') : ''],
            currentEffort: rep.defaultEffort,
            mixedEfforts: [],
          } : rowSettings(row, provider, source?.getEffort ?? getProviderModelEffort);
          const { windows, currentEffort, mixedEfforts } = settings;
          const declaredEfforts = row.byokOnlyModel && !currentEffort
            ? rep.efforts.map(effort => t(`effortLevels.${effort}`)).join(' / ')
            : undefined;
          const price = facts.priced ? pricePresentationOf(row.byokOnlyModel ? null : row.avail[0], rep) : null;
          const quote = price?.kind === 'priced' ? price.current : null;
          const quoteTitle = quote?.source === 'subscription-reference'
            ? t('newChat.modelSelector.pricing.subscriptionEstimate')
            : undefined;
          return (
            <>
              <span data-model-fact="context" title={windows.length > 1 ? windows.map(value => value || '—').join(' / ') : undefined}
                className={cn(MODEL_FACT_CLASS, 'w-[84px] [@container(min-width:520px)]:block')}>
                {windows.length > 1 ? '—' : windows[0]}
              </span>
              {facts.priced && (
                <>
                  <span data-model-fact="input-price" title={quoteTitle} className={cn(MODEL_FACT_CLASS, 'w-[68px] [@container(min-width:680px)]:block')}>
                    {quote ? formatModelPriceAmount(quote.inputPerMtok, quote.currency) : ''}
                  </span>
                  <span data-model-fact="output-price" title={quoteTitle} className={cn(MODEL_FACT_CLASS, 'w-[68px] [@container(min-width:680px)]:block')}>
                    {quote ? formatModelPriceAmount(quote.outputPerMtok, quote.currency) : ''}
                  </span>
                </>
              )}
              <span data-model-fact="effort" title={mixedEfforts.length ? mixedEfforts.map(({ agent, value }) =>
                `${AGENT_LABEL[agent]} · ${value ? t(`effortLevels.${value}`) : '—'}`).join('\n') : declaredEfforts}
                className={cn(MODEL_FACT_CLASS, 'w-[104px]', declaredEfforts && 'truncate', mixedEfforts.length > 0 && 'underline decoration-dotted underline-offset-4', facts.priced ? '[@container(min-width:820px)]:block' : '[@container(min-width:620px)]:block')}>
                {currentEffort ? t(`effortLevels.${currentEffort}`) : declaredEfforts}
              </span>
            </>
          );
        })()}
        {rowAdvancedButton(row)}
        {!visibilityControls ? null : row.byokOnlyModel ? (
          <Switch
            data-setting-id={providersSettings.providers.id}
            disabled={paymentRequired || (pluginModelDisabled && !canReenableRow(row))}
            checked={!pluginModelDisabled}
            onCheckedChange={(checked) => void setRowDisabled(row, !checked)}
            aria-label={localizedModelName(rep.name, t)}
            title={t(pluginModelDisabled ? 'settings.providers.models.enableModel' : 'settings.providers.models.disableModel')}
          />
        ) : capability ? (
          <Switch
            data-capability-enable-switch
            data-setting-id={providersSettings.providers.id}
            disabled={
              paymentRequired ||
              (!capabilityOn &&
                (!canReenableRow(row) || (!rowDisabledEffective(row) && !state.canSelect)))
            }
            checked={capabilityOn}
            onCheckedChange={() => void toggleCapabilityRow(row)}
            aria-label={localizedModelName(rep.name, t)}
          />
        ) : (
          <Switch
            data-setting-id={providersSettings.providers.id}
            disabled={!state.canSelect}
            checked={anyOn}
            onCheckedChange={() => toggleRow(row)}
            aria-label={localizedModelName(rep.name, t)}
          />
        )}
      </div>
    );
  };

  const listEmpty =
    groups.length === 0 &&
    groupedSections.length === 0 &&
    hiddenRows.length === 0 &&
    disabledRows.length === 0 &&
    !query.trim();
  const compactEmpty = Boolean(compactWhenEmpty && listEmpty);
  const compactList = Boolean(compact) || compactEmpty;
  const groupedOrderKeys = useMemo(
    () => groupedSections.map((group) => group.groupKey),
    [groupedSections],
  );
  const canReorderGrouped =
    isGroupedProvider && !readOnly && !query.trim() && visibilityFilter === 'all';

  return (
    <div className={'flex flex-col'}>
      {!compactEmpty && (
        <div
          data-testid="provider-model-toolbar"
          className="wallpaper-sticky-header sticky top-0 z-raised flex flex-col gap-2 bg-[var(--settings-theme-card-bg)] px-5 pb-2 pt-2.5"
        >
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-baseline gap-x-2">
                <span className="text-13 font-medium text-[var(--text-primary)]">
                  {t('settings.providers.models.manage.title')}
                </span>
                {visibilityControls && (
                  <span className="text-11 text-[var(--text-tertiary)]">
                    {t('settings.providers.models.manage.selected', { count: selectedCount })}
                  </span>
                )}
              </div>
              {visibilityControls && (
                <p className="mt-0.5 text-11 text-[var(--text-tertiary)]">
                  {t(
                    selectionAvailable
                      ? 'settings.providers.models.manage.hint'
                      : 'settings.providers.models.manage.connectionRequired',
                  )}
                </p>
              )}
            </div>
            {onRefresh && (
              <button
                data-settings-search-action="Refresh the provider model catalog"
                type="button"
                onClick={onRefresh}
                disabled={refreshing || refreshDisabled}
                aria-busy={refreshing}
                aria-label={refreshLabel}
                title={refreshLabel}
                className={cn(
                  'flex h-7 w-7 shrink-0 select-none items-center justify-center rounded-full transition-colors hover:bg-[var(--surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring-soft)]',
                  (refreshing || refreshDisabled) && 'cursor-not-allowed opacity-60',
                )}
                style={{ color: 'var(--text-secondary)' }}
              >
                <Spinner icon={RefreshCw} size={14} spinning={refreshing} />
              </button>
            )}
            {isGroupedProvider && hasOrderOverride && !readOnly && (
              <Button
                type="button"
                variant="secondary"
                tone="quiet"
                size="sm"
                compact
                onClick={() => resetProviderModelOrder(provider.id)}
                className="shrink-0 gap-1"
              >
                <RotateCcw size={12} aria-hidden />
                {t('settings.providers.models.manage.followUpstreamOrder')}
              </Button>
            )}
            {unionRows.length > 0 && !isGroupedProvider && (
              <Select data-settings-search-action="Choose how the provider model list is arranged"
                label={t('settings.providers.models.manage.arrange')}
                size="compact"
                className="shrink-0"
                value={managementView}
                onValueChange={(value) => {
                  if (value === 'brand' || value === 'model') setManagementView(value);
                }}
                options={[
                  { value: 'brand', label: t('settings.providers.models.manage.byBrand') },
                  { value: 'model', label: t('settings.providers.models.manage.byName') },
                ]}
              />
            )}
            {visibilityControls && (unionRows.length > 0 || onAddSpeechModels || onAddRealtimeModels) && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button data-settings-search-action="Open the model management menu" variant="secondary" size="sm" compact type="button" className="shrink-0">
                    {t('settings.providers.models.manage.menu')}
                    <ChevronDown size={12} aria-hidden />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  {onAddRealtimeModels && <DropdownMenuItem onSelect={onAddRealtimeModels}>
                    {t('bots.voiceMode.realtime.add')}
                  </DropdownMenuItem>}
                  {onAddSpeechModels && (
                    <DropdownMenuItem onSelect={onAddSpeechModels}>
                      {t('settings.providers.speechSetup.add')}
                    </DropdownMenuItem>
                  )}
                  {unionRows.length > 0 && (
                    <>
                      {onAddSpeechModels && <DropdownMenuSeparator />}
                      <DropdownMenuLabel>
                        {t('settings.providers.models.manage.selection')}
                      </DropdownMenuLabel>
                      <DropdownMenuItem
                        disabled={!visibilityWriteAvailable || selectedCount === writableRows.length}
                        onSelect={() => handleBulk('show')}
                      >
                        {t('settings.providers.models.manage.showAll')}
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        disabled={!visibilityWriteAvailable || selectedCount === 0}
                        onSelect={() => handleBulk('hide')}
                      >
                        {t('settings.providers.models.manage.hideAll')}
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        disabled={!visibilityWriteAvailable}
                        onSelect={() => handleBulk('reset')}
                      >
                        {t('settings.providers.models.manage.reset')}
                      </DropdownMenuItem>
                    </>
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </div>
          {(showKindFilter || showSearch || isGroupedProvider) && (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
              {showKindFilter && (
                <SegmentedControl
                  data-settings-search-action="Filter the model list by capability"
                  aria-label={t('settings.providers.models.kindFilter.aria')}
                  value={kindFilter}
                  onValueChange={setKindFilter}
                  density="sm"
                  optionClassName="px-2.5"
                  options={(
                    ['all', ...presentCategories] as Array<ModelCategory | 'chat' | 'all'>
                  ).map((kind) => ({
                    value: kind,
                    label:
                      kind === 'all'
                        ? t('settings.providers.models.kindFilter.all')
                        : kind === 'chat'
                          ? t('settings.providers.models.kindFilter.chat')
                          : t(CATEGORY_LABEL_KEY[kind]),
                  }))}
                />
              )}
              {isGroupedProvider && (
                <SegmentedControl
                  aria-label={t('settings.providers.models.visibilityFilter.aria')}
                  value={visibilityFilter}
                  onValueChange={(value) => {
                    if (value === 'all' || value === 'shown' || value === 'checked') {
                      setVisibilityFilter(value);
                    }
                  }}
                  density="sm"
                  optionClassName="px-2.5"
                  options={[
                    { value: 'all', label: t('settings.providers.models.visibilityFilter.all') },
                    { value: 'shown', label: t('settings.providers.models.visibilityFilter.shown') },
                    { value: 'checked', label: t('settings.providers.models.visibilityFilter.checked') },
                  ]}
                />
              )}
              <span className="min-w-0 flex-1" />
              {showSearch && (
                <SearchInput
                  className="min-w-0 basis-[200px]"
                  data-settings-search-action="Search the provider model list"
                  value={query}
                  onChange={setQuery}
                  placeholder={t('settings.providers.models.search')}
                  aria-label={t('settings.providers.models.search')}
                />
              )}
            </div>
          )}
        </div>
      )}

      <div className={'border-t'} style={{ borderColor: 'var(--settings-theme-card-border)' }}>
        <div
          data-sortable-native-dnd={canReorderGrouped ? 'true' : undefined}
          className={cn('flex flex-col gap-4 px-3 pt-1.5', compactList ? 'pb-2' : 'pb-4')}
        >
          {groups.length === 0 &&
          groupedSections.length === 0 &&
          hiddenRows.length === 0 &&
          disabledRows.length === 0 ? (
            <div
              className={cn(compactEmpty ? 'px-2 py-2 text-left' : 'py-4 text-center', 'text-13')}
              style={{ color: 'var(--text-tertiary)' }}
            >
              {query.trim()
                ? t('settings.providers.models.noResults')
                : (emptyMessage ?? t('settings.providers.models.noResults'))}
            </div>
          ) : isGroupedProvider ? (
            <>
              {groupedSections.length > 0 && <div className="-mb-3">{factHeader}</div>}
              {groupedSections.map((group, groupIndex) => {
                const collapsed = !query.trim() && isCollapsed(group.groupKey);
                const groupTitle = group.isRouting
                  ? t('settings.providers.models.groups.routing')
                  : group.groupKey === OTHER_GROUP_KEY
                    ? t('settings.providers.models.groups.other')
                    : group.groupLabel;
                const moveGroup = (delta: -1 | 1) => {
                  const targetIndex = groupIndex + delta;
                  if (targetIndex < 0 || targetIndex >= groupedOrderKeys.length) return;
                  setProviderGroupOrder(
                    provider.id,
                    reorderListItem(groupedOrderKeys, groupIndex, targetIndex),
                  );
                };
                return (
                  <div
                    key={group.groupKey}
                    data-model-group-key={group.groupKey}
                    data-sortable-native-dnd={canReorderGrouped && group.allModelIds.length > 1 ? 'true' : undefined}
                    draggable={canReorderGrouped && groupedSections.length > 1}
                    onDragStart={
                      canReorderGrouped && groupedSections.length > 1
                        ? (event) => {
                            if (dragModel) return;
                            setDragGroupKey(group.groupKey);
                            event.dataTransfer.effectAllowed = 'move';
                            event.dataTransfer.setData('text/plain', group.groupKey);
                          }
                        : undefined
                    }
                    onDragOver={
                      canReorderGrouped && groupedSections.length > 1
                        ? (event) => {
                            if (!dragGroupKey || dragGroupKey === group.groupKey) return;
                            event.preventDefault();
                            event.dataTransfer.dropEffect = 'move';
                          }
                        : undefined
                    }
                    onDrop={
                      canReorderGrouped && groupedSections.length > 1
                        ? (event) => {
                            if (!dragGroupKey || dragGroupKey === group.groupKey) return;
                            event.preventDefault();
                            const fromIndex = groupedOrderKeys.indexOf(dragGroupKey);
                            const toIndex = groupedOrderKeys.indexOf(group.groupKey);
                            setDragGroupKey(null);
                            if (fromIndex >= 0 && toIndex >= 0 && fromIndex !== toIndex) {
                              setProviderGroupOrder(
                                provider.id,
                                reorderListItem(groupedOrderKeys, fromIndex, toIndex),
                              );
                            }
                          }
                        : undefined
                    }
                    onDragEnd={() => setDragGroupKey(null)}
                    className="flex flex-col"
                  >
                    <div className="flex items-center gap-2 px-2 pb-0.5">
                      {canReorderGrouped && groupedSections.length > 1 && (
                        <GripVertical
                          size={13}
                          className="shrink-0 cursor-grab text-[var(--text-tertiary)] opacity-60 hover:opacity-100"
                          aria-hidden
                        />
                      )}
                      <button
                        data-settings-search-action="Expand or collapse the model category"
                        type="button"
                        onClick={() => toggleCollapsed(group.groupKey)}
                        aria-expanded={!collapsed}
                        className="flex min-w-0 items-center gap-1 text-left transition-opacity hover:opacity-80"
                      >
                        <span
                          className="inline-flex transition-transform duration-[var(--motion-fast)]"
                          style={{
                            color: 'var(--text-tertiary)',
                            transform: collapsed ? 'rotate(-90deg)' : 'none',
                          }}
                        >
                          <ChevronDown size={12} />
                        </span>
                        <span
                          className="truncate text-11 font-medium uppercase"
                          style={{ color: 'var(--text-tertiary)', letterSpacing: '0.5px' }}
                        >
                          {groupTitle}
                        </span>
                        <span
                          className="text-11 tabular-nums"
                          style={{ color: 'var(--text-tertiary)', opacity: 0.6 }}
                        >
                          {group.rows.length}
                        </span>
                      </button>
                      <span className="min-w-0 flex-1" />
                      {canReorderGrouped && groupedSections.length > 1 && (
                        <span className="flex shrink-0 items-center gap-0.5 text-[var(--text-tertiary)]">
                          <button
                            type="button"
                            disabled={groupIndex === 0}
                            aria-label={t('settings.providers.models.groups.moveUpAria', {
                              group: groupTitle,
                            })}
                            onClick={() => moveGroup(-1)}
                            className="flex h-5 w-5 items-center justify-center rounded hover:bg-[var(--surface-hover)] disabled:opacity-30"
                          >
                            <ArrowUp size={11} />
                          </button>
                          <button
                            type="button"
                            disabled={groupIndex === groupedSections.length - 1}
                            aria-label={t('settings.providers.models.groups.moveDownAria', {
                              group: groupTitle,
                            })}
                            onClick={() => moveGroup(1)}
                            className="flex h-5 w-5 items-center justify-center rounded hover:bg-[var(--surface-hover)] disabled:opacity-30"
                          >
                            <ArrowDown size={11} />
                          </button>
                        </span>
                      )}
                      {visibilityControls && !readOnly && (
                        <Switch
                          checked={!group.groupHidden}
                          onCheckedChange={(checked) =>
                            setProviderGroupHidden(provider.id, group.groupKey, !checked)
                          }
                          aria-label={t('settings.providers.models.groups.toggleAria', {
                            group: groupTitle,
                          })}
                        />
                      )}
                    </div>
                    {!collapsed &&
                      group.rows.map((row, rowIndex) =>
                        renderModelRow(row, {
                          groupKey: group.groupKey,
                          modelIds: group.allModelIds,
                          index: rowIndex,
                          groupHidden: group.groupHidden,
                          canReorder: canReorderGrouped && group.allModelIds.length > 1,
                        }),
                      )}
                  </div>
                );
              })}
            </>
          ) : (
            <>
            {groups.length > 0 && <div className="-mb-3">{factHeader}</div>}
            {groups.map((g) => {
              const collapsed = showGroupHeaders && !query.trim() && isCollapsed(g.key);
              const userProvider = provider.source === 'user';
              const wholeGroupCapability =
                g.kind !== 'chat' &&
                g.rows.length > 0 &&
                g.rows.every((r) => isCapabilityRow(r, userProvider));
              return (
                <div key={g.key} className="flex flex-col">
                  {showGroupHeaders && (
                    <button
                      data-settings-search-action="Expand or collapse the model category"
                      type="button"
                      onClick={() => toggleCollapsed(g.key)}
                      aria-expanded={!collapsed}
                      className="flex items-center gap-1 self-start px-2 pb-0.5 text-left transition-opacity hover:opacity-80"
                    >
                      <span
                        className="inline-flex transition-transform duration-150"
                        style={{
                          color: 'var(--text-tertiary)',
                          transform: collapsed ? 'rotate(-90deg)' : 'none',
                        }}
                      >
                        <ChevronDown size={12} />
                      </span>
                      <span
                        className="text-11 font-medium uppercase"
                        style={{ color: 'var(--text-tertiary)', letterSpacing: '0.5px' }}
                      >
                        {(g.brand ? localizedBrandName(g.brand, t) : undefined) ??
                          (g.kind === 'chat'
                            ? t('settings.providers.models.kindFilter.chat')
                            : t(CATEGORY_LABEL_KEY[g.kind]))}
                      </span>
                      <span
                        className="text-11 tabular-nums"
                        style={{ color: 'var(--text-tertiary)', opacity: 0.6 }}
                      >
                        {g.rows.length}
                      </span>
                    </button>
                  )}
                  {visibilityControls && wholeGroupCapability && !collapsed && (
                    <span
                      className={cn('pb-1 text-11 leading-snug', showGroupHeaders && 'pl-6')}
                      style={{ color: 'var(--text-tertiary)' }}
                    >
                      {t('settings.providers.models.capabilityGroupHint')}
                    </span>
                  )}
                  {!collapsed && g.rows.map((row) => renderModelRow(row))}
                </div>
              );
            })}
            </>
          )}

          {hiddenRows.length > 0 && (
            <div className="flex flex-col">
              <div className="flex items-center gap-1 px-2 pb-0.5">
                <span
                  className="text-11 font-medium uppercase"
                  style={{ color: 'var(--text-tertiary)', letterSpacing: '0.5px' }}
                >
                  {t('settings.providers.models.hiddenGroup')}
                </span>
                <span
                  className="text-11 tabular-nums"
                  style={{ color: 'var(--text-tertiary)', opacity: 0.6 }}
                >
                  {hiddenRows.length}
                </span>
              </div>
              {hiddenRows.map((row) => renderModelRow(row))}
            </div>
          )}

          {(disabledRows.length > 0 || disabledGroupOverrideCount > 0) &&
            (() => {
              const collapsed = !query.trim() && isCollapsed(DISABLED_GROUP_KEY);
              return (
                <div className="flex flex-col">
                  <div className="flex items-center gap-2 pb-0.5">
                    <button
                      data-settings-search-action="Expand or collapse disabled models"
                      type="button"
                      onClick={() => toggleCollapsed(DISABLED_GROUP_KEY)}
                      aria-expanded={!collapsed}
                      className="flex items-center gap-1 px-2 text-left transition-opacity hover:opacity-80"
                    >
                      <span
                        className="inline-flex transition-transform duration-150"
                        style={{
                          color: 'var(--text-tertiary)',
                          transform: collapsed ? 'rotate(-90deg)' : 'none',
                        }}
                      >
                        <ChevronDown size={12} />
                      </span>
                      <span
                        className="text-11 font-medium uppercase"
                        style={{ color: 'var(--text-tertiary)', letterSpacing: '0.5px' }}
                      >
                        {t('settings.providers.models.disabledGroup')}
                      </span>
                      <span
                        className="text-11 tabular-nums"
                        style={{ color: 'var(--text-tertiary)', opacity: 0.6 }}
                      >
                        {disabledRows.length > 0
                          ? disabledRows.length
                          : disabledGroupOverrideCount}
                      </span>
                    </button>
                    {!hasLockedDisabledRow && !readOnly && (
                      <Button
                        data-setting-id={providersSettings.providers.id}
                        variant="secondary"
                        size="xxs"
                        compact
                        tone="quiet"
                        type="button"
                        disabled={!selectionAvailable}
                        onClick={resetDisableOverrides}
                      >
                        {t('settings.providers.models.enableAllModels')}
                      </Button>
                    )}
                  </div>
                  {!collapsed &&
                    disabledRows.map((row) => {
                      if (row.byokOnlyModel) return renderModelRow(row);
                      const rep = row.byAgent[row.avail[0]]!;
                      const paymentRequired = isRowPaymentRequired(row);
                      return (
                        <div
                          key={row.id}
                          ref={focusedRow?.id === row.id ? focusRowRef : undefined}
                          tabIndex={focusedRow?.id === row.id ? -1 : undefined}
                          data-deep-link-target={focusedRow?.id === row.id ? 'true' : undefined}
                          className={cn(
                            'flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg px-2 py-1.5',
                            focusedRow?.id === row.id &&
                              'bg-[var(--surface-hover)] ring-2 ring-[var(--focus-ring)]',
                          )}
                        >
                          {renderModelName(row, 'var(--text-disabled)')}
                          <span
                            className="shrink-0 text-12"
                            style={{ color: 'var(--text-tertiary)' }}
                          >
                            {modelBrand(rep)
                              ? localizedBrandName(modelBrand(rep)!, t)
                              : t(CATEGORY_LABEL_KEY[rowCategory(row)])}
                          </span>
                          <span className="min-w-0 flex-1" />
                          {paymentRequired && (
                            <Badge data-payment-required-badge icon={<Lock size={11} />}>
                              {t(
                                isRowUpstreamApplicationRequired(row)
                                  ? 'settings.providers.models.upstreamApplicationRequired'
                                  : 'settings.providers.models.paymentRequired',
                              )}
                            </Badge>
                          )}
                          {!paymentRequired && !readOnly && (
                            <Button
                              data-setting-id={providersSettings.providers.id}
                              variant="secondary"
                              size="xs"
                              compact
                              type="button"
                              disabled={!selectionAvailable}
                              onClick={() => setRowDisabled(row, false)}
                              className="ml-auto shrink-0"
                            >
                              {t('settings.providers.models.enableModel')}
                            </Button>
                          )}
                          {localModels && !readOnly && (
                            <Button
                              data-settings-search-action="Delete the installed local model"
                              variant="secondary"
                              size="xs"
                              tone="danger"
                              compact
                              type="button"
                              onClick={() => void deleteInstalledModel(row)}
                              className="shrink-0"
                            >
                              {t('settings.providers.local.deleteModel')}
                            </Button>
                          )}
                        </div>
                      );
                    })}
                </div>
              );
            })()}
        </div>
      </div>
      <ModelAdvancedDrawer
        provider={provider}
        row={currentAdvancedRow}
        selectedMemberId={advancedRow?.id}
        onSelectMember={setAdvancedRow}
        open={advancedOpen && currentAdvancedRow !== null}
        onOpenChange={(next) => {
          setAdvancedOpen(next);
        }}
        pricePresentationOf={pricePresentationOf}
        disabled={currentAdvancedRow ? rowDisabledEffective(currentAdvancedRow) : false}
        canEnable={currentAdvancedRow ? canReenableRow(currentAdvancedRow) : true}
        paymentRequired={currentAdvancedRow ? isRowPaymentRequired(currentAdvancedRow) : false}
        onDisable={async (row) => {
          if (await setRowDisabled(row, !rowDisabledEffective(row))) setAdvancedOpen(false);
        }}
        {...(localModels
          ? {
              onDeleteLocal: (row: UnionModelRow) => {
                setAdvancedOpen(false);
                void deleteInstalledModel(row);
              },
            }
          : {})}
      />
    </div>
  );
}
