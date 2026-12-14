import { BOT_MODEL_CHAIN_MAX, normalizeBotModelChain, normalizeBotModelRoute, type BotModelRoute } from '../../shared/botModelChain.js';

const MAX_REFS = 100;
const MAX_REF_LENGTH = 200;

type SelectionMode = 'inherit' | 'allowlist';

export interface CompanionCapabilitiesValue {
  skills?: string[];
  skillMode?: SelectionMode;
  skillsExcluded?: string[];
  toolsets?: string[];
  toolsetMode?: SelectionMode;
  mcpServers?: string[];
  mcpMode?: SelectionMode;
  mcpServerNames?: Record<string, string>;
  memory?: boolean;
  inputHandoff?: boolean;
  allowSchedulerFollow?: boolean;
  systemSkillsOff?: string[];
  gender?: string;
  modelChain?: BotModelRoute[];
  taskModel?: BotModelRoute;
}

const refs = (value: unknown): string[] | undefined => Array.isArray(value)
  ? [...new Set(value.filter((id): id is string => typeof id === 'string' && !!id.trim() && id.length <= MAX_REF_LENGTH))].slice(0, MAX_REFS)
  : undefined;
const skillIds = (value: unknown[]): string[] =>
  [...new Set(value.filter((id): id is string => typeof id === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(id)))].slice(0, 16);
const mode = (value: unknown): SelectionMode | undefined => (value === 'inherit' || value === 'allowlist' ? value : undefined);
const MAX_NAME_LENGTH = 80;
function referencedNames(raw: unknown, ids: string[] | undefined): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !ids?.length) return undefined;
  const names: Record<string, string> = {};
  for (const id of ids) {
    const name = (raw as Record<string, unknown>)[id];
    if (typeof name === 'string' && name.trim()) names[id] = name.trim().slice(0, MAX_NAME_LENGTH);
  }
  return Object.keys(names).length ? names : undefined;
}
const portableRoute = (route: BotModelRoute) => !route.agentDeviceId;
const withoutModelGroup = ({ modelGroup: _group, ...route }: BotModelRoute): BotModelRoute => route;
function carriedTaskModel(value: unknown): BotModelRoute | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Partial<BotModelRoute>;
  if (!['claude', 'codex', 'pi'].includes(String(record.harness))) return undefined;
  const route = normalizeBotModelRoute(value);
  return route && portableRoute(route) ? route : undefined;
}

export function portableCompanionCapabilities(config: Record<string, unknown>, explicitChain: BotModelRoute[] | null,
  localMcpNames: Record<string, string> = {}): CompanionCapabilitiesValue {
  const value: CompanionCapabilitiesValue = {};
  for (const [field, selection] of [['skills', 'skillMode'], ['toolsets', 'toolsetMode'], ['mcpServers', 'mcpMode']] as const) {
    const list = refs(config[field]);
    if (list) value[field] = list;
    const selected = mode(config[selection]);
    if (selected) value[selection] = selected;
  }
  const mcpNames = referencedNames({ ...(config.mcpServerNames as Record<string, unknown> | undefined), ...localMcpNames }, value.mcpServers);
  if (mcpNames) value.mcpServerNames = mcpNames;
  const excluded = refs(config.skillsExcluded);
  if (excluded) value.skillsExcluded = excluded;
  for (const field of ['memory', 'inputHandoff', 'allowSchedulerFollow'] as const) {
    if (typeof config[field] === 'boolean') value[field] = config[field];
  }
  if (Array.isArray(config.systemSkillsOff)) value.systemSkillsOff = skillIds(config.systemSkillsOff);
  if (typeof config.gender === 'string' && config.gender.length <= 16) value.gender = config.gender;
  const chain = (explicitChain ?? []).filter(portableRoute).map(withoutModelGroup);
  if (chain.length) value.modelChain = chain;
  const task = carriedTaskModel(config.taskModelOverride);
  if (task) value.taskModel = task;
  return value;
}

export function parseCompanionCapabilities(raw: unknown): CompanionCapabilitiesValue | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const input = raw as Record<string, unknown>;
  const value: CompanionCapabilitiesValue = {};
  for (const [field, selection] of [['skills', 'skillMode'], ['toolsets', 'toolsetMode'], ['mcpServers', 'mcpMode']] as const) {
    const list = refs(input[field]);
    if (list) value[field] = list;
    const selected = mode(input[selection]);
    if (selected) value[selection] = selected;
  }
  const mcpNames = referencedNames(input.mcpServerNames, value.mcpServers);
  if (mcpNames) value.mcpServerNames = mcpNames;
  const excluded = refs(input.skillsExcluded);
  if (excluded) value.skillsExcluded = excluded;
  for (const field of ['memory', 'inputHandoff', 'allowSchedulerFollow'] as const) {
    if (typeof input[field] === 'boolean') value[field] = input[field];
  }
  if (Array.isArray(input.systemSkillsOff)) value.systemSkillsOff = skillIds(input.systemSkillsOff);
  if (typeof input.gender === 'string' && input.gender.length <= 16) value.gender = input.gender;
  const chain = normalizeBotModelChain(input.modelChain).filter(portableRoute).map(withoutModelGroup).slice(0, BOT_MODEL_CHAIN_MAX);
  if (chain.length) value.modelChain = chain;
  const task = carriedTaskModel(input.taskModel);
  if (task) value.taskModel = task;
  return value;
}

export type CompanionArrivalNotice = 'permissions' | 'model' | 'model_setup' | 'partial_content';

export function companionCapabilitiesPatch(value: CompanionCapabilitiesValue): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  for (const field of ['skills', 'skillMode', 'skillsExcluded', 'toolsets', 'toolsetMode', 'mcpServers', 'mcpMode', 'mcpServerNames', 'memory', 'inputHandoff', 'allowSchedulerFollow', 'systemSkillsOff'] as const) {
    if (value[field] !== undefined) patch[field] = value[field];
  }
  Object.assign(patch, { modelOverride: null, modelChainOverride: null });
  patch.taskModelOverride = value.taskModel ?? null;
  return patch;
}
