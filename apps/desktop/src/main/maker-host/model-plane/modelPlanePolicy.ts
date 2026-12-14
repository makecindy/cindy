import { expandedRegistryEntries, providerMediaField } from '@cindy/model-providers';

import {
  clampEffortToSupported,
  defaultEffortForCapabilities,
  modelDefaultEffort,
  findModelRegistryRoute,
  type AgentKind,
  type CatalogModel,
  type ModelRegistry,
  type ModelRegistryEntry,
} from '@cindy/model-providers';

import { CHATGPT_MODEL_PREFIX } from '../../../shared/subscriptionModels.js';

export type RootAgentKind = 'claude-code' | 'codex';

export interface BuiltinModelPlanePolicy {
  roots: readonly RootAgentKind[];
  membershipGatedBridges: readonly RootAgentKind[];
}

export const MODEL_PLANE_POLICIES: ReadonlyMap<string, BuiltinModelPlanePolicy> = new Map([
  ['openai', { roots: ['codex'], membershipGatedBridges: ['claude-code'] }],
  ['anthropic', { roots: ['claude-code'], membershipGatedBridges: ['codex'] }],
  ['xai', { roots: ['claude-code', 'codex'], membershipGatedBridges: [] }],
]);

function canonicalRegistryEntryModelId(providerId: string, consumerModelId: string): string | null {
  const modelId = consumerModelId.trim();
  if (!modelId) return null;
  if (providerId !== 'openai') return modelId;
  if (!modelId.startsWith(CHATGPT_MODEL_PREFIX)) return null;
  const rootModelId = modelId.slice(CHATGPT_MODEL_PREFIX.length);
  return rootModelId || null;
}

export function isRegistryTombstoneForConsumer(
  registry: ModelRegistry | null | undefined,
  providerId: string,
  modelId: string,
  agent: AgentKind,
): boolean {
  const policy = MODEL_PLANE_POLICIES.get(providerId);
  if (!registry || !policy) return false;

  if (agent === 'pi') return false;
  const registryAgent =
    policy.roots.includes(agent) || policy.membershipGatedBridges.includes(agent) ? agent : null;
  if (!registryAgent) return false;

  const canonicalModelId = canonicalRegistryEntryModelId(providerId, modelId);
  if (canonicalModelId) {
    const exactEntry = registry.models.find(
      (entry) => entry.id === `${providerId}/${canonicalModelId}`,
    );
    const exactRoute = exactEntry?.routes.find(
      (route) => route.providerId === providerId && route.agents.includes(registryAgent),
    );
    if (exactEntry && exactRoute) return exactEntry.status === 'retired';
  }

  return (
    findModelRegistryRoute(registry, providerId, modelId, registryAgent)?.entry.status === 'retired'
  );
}

const VALID_EFFORTS: ReadonlySet<string> = new Set([
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
  'persistent',
]);
type Effort = CatalogModel['efforts'][number];

export function toChatgptBridgeModel(model: CatalogModel): CatalogModel {
  return { ...model, id: `${CHATGPT_MODEL_PREFIX}${model.id}` };
}

export interface ConsumerAddition {
  model: CatalogModel;
  upstreamModelId: string;
}

export interface RootRegistryPlan {
  overlays: Map<string, Partial<CatalogModel>>;
  additions: CatalogModel[];
  retired: Set<string>;
  bridgeExcluded: Set<string>;
}

export interface ModelPlaneWarning {
  source: 'registry' | 'local';
  providerId: string;
  agent: RootAgentKind;
  modelId: string;
  reason: string;
}

export interface ModelPlaneRegistryPlan {
  roots: Map<string, RootRegistryPlan>;
  consumers: Map<string, Map<string, Partial<CatalogModel>>>;
  consumerAdditions: Map<string, ConsumerAddition[]>;
  warnings: ModelPlaneWarning[];
}

export function rootPlanKey(providerId: string, agent: RootAgentKind): string {
  return `${providerId}:${agent}`;
}

export function consumerPlanKey(providerId: string, agent: AgentKind): string {
  return `${providerId}:${agent}`;
}

function emptyRootPlan(): RootRegistryPlan {
  return { overlays: new Map(), additions: [], retired: new Set(), bridgeExcluded: new Set() };
}

type MaterializedStatus = 'active' | 'alpha' | 'deprecated';

function materializableStatus(status: string | undefined): MaterializedStatus | null {
  switch (status) {
    case 'active':
      return 'active';
    case 'preview':
      return 'alpha';
    case 'deprecated':
      return 'deprecated';
    default:
      return null;
  }
}

interface EffectiveRouteFields {
  name: string;
  group?: string;
  description?: string;
  sortOrder?: number;
  contextWindow?: number;
  contextWindowMax?: number;
  maxOutput?: number;
  efforts?: Effort[];
  defaultEffort?: Effort | null;
  supportsFastMode?: boolean;
  defaultEnabled?: boolean;
  validationError?: string;
}

function effectiveRouteFields(
  entry: ModelRegistryEntry,
  agent?: RootAgentKind,
): EffectiveRouteFields {
  const override = agent ? entry.perAgent?.[agent] : undefined;
  const efforts = override?.efforts ?? entry.efforts;
  const candidateDefaultEffort = modelDefaultEffort(entry);
  const hasInvalidEffort =
    efforts !== undefined &&
    (!Array.isArray(efforts) || efforts.some((effort) => !VALID_EFFORTS.has(effort)));
  const validatedEfforts =
    efforts !== undefined && !hasInvalidEffort ? ([...efforts] as Effort[]) : undefined;
  const defaultEffort: Effort | null | undefined =
    candidateDefaultEffort === null || validatedEfforts?.length === 0
      ? null
      : validatedEfforts === undefined
        ? candidateDefaultEffort !== undefined && VALID_EFFORTS.has(candidateDefaultEffort)
          ? (candidateDefaultEffort as Effort)
          : undefined
        : ((clampEffortToSupported(candidateDefaultEffort, validatedEfforts) ??
            defaultEffortForCapabilities(validatedEfforts)) as Effort | null);
  return {
    name: entry.name,
    ...(entry.group !== undefined ? { group: entry.group } : {}),
    ...(entry.description !== undefined ? { description: entry.description } : {}),
    ...(entry.sortOrder !== undefined ? { sortOrder: entry.sortOrder } : {}),
    ...(override?.contextWindow !== undefined || entry.contextWindow !== undefined
      ? { contextWindow: override?.contextWindow ?? entry.contextWindow }
      : {}),
    ...(entry.contextWindow !== undefined ? { contextWindowMax: entry.contextWindow } : {}),
    ...(entry.maxOutputTokens !== undefined ? { maxOutput: entry.maxOutputTokens } : {}),
    ...(validatedEfforts !== undefined ? { efforts: validatedEfforts } : {}),
    ...(defaultEffort !== undefined ? { defaultEffort } : {}),
    ...(override?.supportsFastMode !== undefined || entry.supportsFastMode !== undefined
      ? { supportsFastMode: override?.supportsFastMode ?? entry.supportsFastMode }
      : {}),
    ...(override?.defaultEnabled !== undefined || entry.defaultEnabled !== undefined
      ? { defaultEnabled: override?.defaultEnabled ?? entry.defaultEnabled }
      : {}),
    ...(hasInvalidEffort ? { validationError: 'route has invalid effort token' } : {}),
  };
}

export function planRegistryRoots(registry: ModelRegistry | undefined): ModelPlaneRegistryPlan {
  const plan: ModelPlaneRegistryPlan = {
    roots: new Map(),
    consumers: new Map(),
    consumerAdditions: new Map(),
    warnings: [],
  };
  if (!registry) return plan;
  const claimedRootRoutes = new Set<string>();
  for (const entry of expandedRegistryEntries(registry)) {
    const status = materializableStatus(entry.status);
    for (const route of entry.routes) {
      const policy = MODEL_PLANE_POLICIES.get(route.providerId);
      if (!policy) continue;
      if (route.agents.length === 0 && providerMediaField(entry.mode)) continue;
      const routeAgents = route.agents as readonly RootAgentKind[];
      const memberRoots = policy.roots.filter((agent) => routeAgents.includes(agent));
      const canonicalPrefix = `${route.providerId}/`;
      const consumerAliasId = entry.id.startsWith(canonicalPrefix)
        ? entry.id.slice(canonicalPrefix.length)
        : null;
      const isConsumerAlias =
        consumerAliasId !== null && consumerAliasId.length > 0 && consumerAliasId !== route.modelId;

      if (
        route.providerId === 'openai' &&
        memberRoots.length === 0 &&
        isConsumerAlias &&
        routeAgents.includes('claude-code')
      ) {
        if (status === null) continue;
        const fields = effectiveRouteFields(entry, 'claude-code');
        if (fields.validationError) {
          plan.warnings.push({
            source: 'registry',
            providerId: route.providerId,
            agent: 'claude-code',
            modelId: consumerAliasId,
            reason: `claude-code consumer alias ${fields.validationError}`,
          });
          continue;
        }
        const materialized = toMaterializedModel(consumerAliasId, fields, status);
        if (typeof materialized === 'string') {
          plan.warnings.push({
            source: 'registry',
            providerId: route.providerId,
            agent: 'claude-code',
            modelId: consumerAliasId,
            reason: `claude-code consumer alias ${materialized}`,
          });
          continue;
        }
        const key = consumerPlanKey(route.providerId, 'claude-code');
        const additions = plan.consumerAdditions.get(key) ?? [];
        additions.push({ model: materialized, upstreamModelId: route.modelId });
        plan.consumerAdditions.set(key, additions);
        continue;
      }
      if (entry.status !== undefined && memberRoots.length === 0) {
        plan.warnings.push({
          source: 'registry',
          providerId: route.providerId,
          agent: policy.roots[0]!,
          modelId: route.modelId,
          reason: 'route has no canonical root agent membership',
        });
        continue;
      }
      let acceptedRoot = false;
      for (const agent of memberRoots) {
        const claimKey = `${route.providerId}\u0000${agent}\u0000${route.modelId}`;
        if (claimedRootRoutes.has(claimKey)) {
          plan.warnings.push({
            source: 'registry',
            providerId: route.providerId,
            agent,
            modelId: route.modelId,
            reason: 'multiple registry entries claim the same provider root route',
          });
          continue;
        }
        claimedRootRoutes.add(claimKey);
        acceptedRoot = true;
        const key = rootPlanKey(route.providerId, agent);
        let rootPlan = plan.roots.get(key);
        if (!rootPlan) {
          rootPlan = emptyRootPlan();
          plan.roots.set(key, rootPlan);
        }
        if (entry.status === 'retired') {
          rootPlan.retired.add(route.modelId);
          continue;
        }
        const fields = effectiveRouteFields(entry, agent);
        if (fields.validationError) {
          plan.warnings.push({
            source: 'registry',
            providerId: route.providerId,
            agent,
            modelId: route.modelId,
            reason: fields.validationError,
          });
          continue;
        }
        const overlay = toOverlay(fields, status);
        if (Object.keys(overlay).length > 0) rootPlan.overlays.set(route.modelId, overlay);
        if (status === null) continue;
        const materialized = toMaterializedModel(route.modelId, fields, status);
        if (typeof materialized === 'string') {
          plan.warnings.push({
            source: 'registry',
            providerId: route.providerId,
            agent,
            modelId: route.modelId,
            reason: materialized,
          });
          continue;
        }
        rootPlan.additions.push(materialized);
      }
      if (!acceptedRoot) continue;
      for (const bridgeAgent of policy.membershipGatedBridges) {
        if (!routeAgents.includes(bridgeAgent)) continue;
        const fields = effectiveRouteFields(entry, bridgeAgent);
        fields.defaultEnabled = entry.perAgent?.[bridgeAgent]?.defaultEnabled ?? false;
        if (fields.validationError) {
          plan.warnings.push({
            source: 'registry',
            providerId: route.providerId,
            agent: bridgeAgent,
            modelId: route.modelId,
            reason: fields.validationError,
          });
          continue;
        }
        const key = consumerPlanKey(route.providerId, bridgeAgent);
        let overlays = plan.consumers.get(key);
        if (!overlays) {
          overlays = new Map();
          plan.consumers.set(key, overlays);
        }
        overlays.set(route.modelId, toOverlay(fields, status));
      }
      if (entry.status === undefined) continue;
      for (const bridgeAgent of policy.membershipGatedBridges) {
        if (routeAgents.includes(bridgeAgent)) continue;
        for (const rootAgent of policy.roots) {
          const key = rootPlanKey(route.providerId, rootAgent);
          let rootPlan = plan.roots.get(key);
          if (!rootPlan) {
            rootPlan = emptyRootPlan();
            plan.roots.set(key, rootPlan);
          }
          rootPlan.bridgeExcluded.add(route.modelId);
        }
      }
    }
  }
  return plan;
}

export function applyRegistryConsumerOverlay(
  model: CatalogModel,
  providerId: string,
  consumer: AgentKind,
  rootModelId: string,
  plan: ModelPlaneRegistryPlan,
): CatalogModel {
  const overlay = plan.consumers.get(consumerPlanKey(providerId, consumer))?.get(rootModelId);
  const bridge =
    MODEL_PLANE_POLICIES.get(providerId)?.membershipGatedBridges.includes(
      consumer as RootAgentKind,
    ) === true;
  const withDefaults = bridge ? { ...model, defaultEnabled: false } : model;
  return overlay ? applyExistingRegistryOverlay(withDefaults, overlay) : withDefaults;
}

function applyExistingRegistryOverlay(
  model: CatalogModel,
  overlay: Partial<CatalogModel>,
): CatalogModel {
  const overlaid = { ...model, ...overlay };
  if (overlay.efforts !== undefined) {
    const { efforts, defaultEffort } = overlaid;
    if (efforts.length === 0) return { ...overlaid, defaultEffort: null };
    if (defaultEffort !== null && !efforts.includes(defaultEffort)) {
      return {
        ...overlaid,
        defaultEffort: defaultEffortForCapabilities(efforts),
      };
    }
  }
  return overlaid;
}

function toOverlay(
  fields: EffectiveRouteFields,
  status: MaterializedStatus | null,
): Partial<CatalogModel> {
  return {
    name: fields.name,
    ...(fields.group !== undefined ? { group: fields.group } : {}),
    ...(fields.description !== undefined ? { description: fields.description } : {}),
    ...(fields.sortOrder !== undefined ? { sortOrder: fields.sortOrder } : {}),
    ...(fields.contextWindow !== undefined && fields.contextWindow > 0
      ? { contextWindow: fields.contextWindow, contextWindowVerified: true }
      : {}),
    ...(fields.contextWindowMax !== undefined ? { contextWindowMax: fields.contextWindowMax } : {}),
    ...(fields.maxOutput !== undefined ? { maxOutput: fields.maxOutput } : {}),
    ...(fields.efforts !== undefined ? { efforts: fields.efforts } : {}),
    ...(fields.defaultEffort !== undefined ? { defaultEffort: fields.defaultEffort } : {}),
    ...(fields.supportsFastMode !== undefined ? { supportsFastMode: fields.supportsFastMode } : {}),
    ...(status === 'deprecated'
      ? { status, defaultEnabled: false }
      : status !== null
        ? { status }
        : {}),
    ...(status !== 'deprecated' && fields.defaultEnabled !== undefined
      ? { defaultEnabled: fields.defaultEnabled }
      : {}),
  };
}

function toMaterializedModel(
  modelId: string,
  fields: EffectiveRouteFields,
  status: MaterializedStatus,
): CatalogModel | string {
  if (fields.contextWindow === undefined || fields.contextWindow <= 0) {
    return 'materializable route has no positive contextWindow';
  }
  const efforts = fields.efforts ?? [];
  const defaultEffort: Effort | null =
    fields.defaultEffort === null || efforts.length === 0
      ? null
      : ((clampEffortToSupported(fields.defaultEffort, efforts) ??
          defaultEffortForCapabilities(efforts)) as Effort | null);
  return {
    id: modelId,
    name: fields.name,
    ...(fields.group !== undefined ? { group: fields.group } : {}),
    ...(fields.description !== undefined ? { description: fields.description } : {}),
    ...(fields.sortOrder !== undefined ? { sortOrder: fields.sortOrder } : {}),
    contextWindow: fields.contextWindow,
    contextWindowVerified: true,
    ...(fields.contextWindowMax !== undefined ? { contextWindowMax: fields.contextWindowMax } : {}),
    ...(fields.maxOutput !== undefined ? { maxOutput: fields.maxOutput } : {}),
    efforts,
    defaultEffort,
    ...(fields.supportsFastMode !== undefined ? { supportsFastMode: fields.supportsFastMode } : {}),
    status,
    ...(status === 'deprecated'
      ? { defaultEnabled: false }
      : fields.defaultEnabled !== undefined
        ? { defaultEnabled: fields.defaultEnabled }
        : {}),
  };
}

export function applyRootRegistryPlan(
  models: readonly CatalogModel[],
  rootPlan: RootRegistryPlan | undefined,
  materialize: boolean,
): CatalogModel[] {
  if (!rootPlan) return [...models];
  const existingIds = new Set(models.map((m) => m.id));
  const out = models.map((m) => {
    const overlay = rootPlan.overlays.get(m.id);
    const overlaid = overlay ? applyExistingRegistryOverlay(m, overlay) : m;
    return rootPlan.retired.has(m.id) ? { ...overlaid, status: 'retired' as const } : overlaid;
  });
  if (!materialize) return out;
  for (const addition of rootPlan.additions) {
    if (existingIds.has(addition.id)) continue;
    out.push(addition);
    existingIds.add(addition.id);
  }
  return out;
}
