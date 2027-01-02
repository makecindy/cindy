import type { Capabilities, CapabilityStatus, EffortDescriptor, ModelDescriptor, PermissionModeDescriptor } from '../../types/capabilities.js';
import type { Effort, PermissionMode } from '../../types/common.js';
import { fastModeOfSpeed, MODEL_SPEEDS, normalizeModelSpeeds, type FastMode, type ModelSpeed } from '@cindy/maker-shared/agent-capabilities';
import type { AcpConfigOption, AcpInitializeResult } from './protocol.js';

const SDK_MISSING: CapabilityStatus = { supported: false, reason: 'sdk-missing', upstreamRef: 'Agent Client Protocol v1' };
const SUPPORTED: CapabilityStatus = { supported: true };

const MAPPABLE_EFFORTS: readonly Effort[] = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

export const ACP_PERMISSION_MODES: readonly PermissionModeDescriptor[] = [
  {
    id: 'ask',
    displayName: 'Default permissions',
    description: 'Every permission request from the agent is shown to you for a decision.',
  },
  {
    id: 'auto',
    displayName: 'Auto-review',
    description: 'Permission requests from the agent are reviewed by an AI model; you confirm when needed.',
  },
  {
    id: 'bypassPermissions',
    displayName: 'Full access',
    description: 'Permission requests from the agent are approved automatically. Use only for trusted tasks.',
  },
];

export const ACP_SUPPORTED_PERMISSION_MODES: ReadonlySet<PermissionMode> = new Set(ACP_PERMISSION_MODES.map((mode) => mode.id));

export function supportsAcpAutoReview(modes: readonly PermissionMode[]): boolean {
  return modes.some((mode) => mode === 'auto' || mode === 'default' || mode === 'ask')
    || !modes.some((mode) => mode === 'plan' || mode === 'acceptEdits');
}

function ensureAcpAutoPermissionMode(modes: readonly PermissionModeDescriptor[]): PermissionModeDescriptor[] {
  if (modes.some((mode) => mode.id === 'auto') || !supportsAcpAutoReview(modes.map((mode) => mode.id))) {
    return [...modes];
  }
  const auto = ACP_PERMISSION_MODES.find((mode) => mode.id === 'auto')!;
  const out = [...modes];
  const planIndex = out.findIndex((mode) => mode.id === 'plan');
  if (planIndex >= 0) {
    out.splice(planIndex, 0, auto);
    return out;
  }
  const bypassIndex = out.findIndex((mode) => mode.id === 'bypassPermissions');
  if (bypassIndex >= 0) {
    out.splice(bypassIndex, 0, auto);
    return out;
  }
  out.push(auto);
  return out;
}

const MAPPABLE_MODES: readonly PermissionMode[] = ['ask', 'default', 'acceptEdits', 'auto', 'plan'];

function modeKey(value: string): string {
  return value.toLowerCase().replace(/[-_\s]/g, '');
}

export function findModeOption(options: readonly AcpConfigOption[]): AcpConfigOption | undefined {
  return options.find((option) => option.type === 'select' && option.category === 'mode')
    ?? options.find((option) => option.type === 'select' && option.id === 'mode');
}

export interface MappedAcpMode {
  mode: PermissionMode;
  value: string;
  name: string;
}

export function mapModeValues(option: AcpConfigOption | undefined): MappedAcpMode[] {
  if (!option) return [];
  const out: MappedAcpMode[] = [];
  for (const entry of option.options) {
    const mode = MAPPABLE_MODES.find((candidate) => modeKey(candidate) === modeKey(entry.value));
    if (mode && !out.some((mapped) => mapped.mode === mode)) out.push({ mode, value: entry.value, name: entry.name });
  }
  return out;
}

export function acpPermissionModes(options: readonly AcpConfigOption[]): PermissionModeDescriptor[] {
  const agentModes = mapModeValues(findModeOption(options));
  if (agentModes.length === 0) return [...ACP_PERMISSION_MODES];
  const fullAccess = ACP_PERMISSION_MODES.find((mode) => mode.id === 'bypassPermissions')!;
  return ensureAcpAutoPermissionMode([
    ...agentModes.map((mapped) => ({ id: mapped.mode, displayName: mapped.name })),
    fullAccess,
  ]);
}

export function findModelOption(options: readonly AcpConfigOption[]): AcpConfigOption | undefined {
  return options.find((option) => option.type === 'select' && option.category === 'model')
    ?? options.find((option) => option.type === 'select' && option.id === 'model');
}

export function findEffortOption(options: readonly AcpConfigOption[]): AcpConfigOption | undefined {
  return options.find((option) => option.type === 'select' && option.category === 'thought_level')
    ?? options.find((option) => option.type === 'select' && (option.id === 'reasoning_effort' || option.id === 'thought_level'));
}

export interface AcpEffortMapping {
  effort: Effort;
  value: string;
  name: string;
}

export function mapEffortValues(option: AcpConfigOption | undefined): AcpEffortMapping[] {
  if (!option) return [];
  const out: AcpEffortMapping[] = [];
  for (const entry of option.options) {
    const effort = MAPPABLE_EFFORTS.find((candidate) => candidate === entry.value.toLowerCase());
    if (effort && !out.some((mapped) => mapped.effort === effort)) out.push({ effort, value: entry.value, name: entry.name });
  }
  return out;
}

export function currentEffort(option: AcpConfigOption | undefined): Effort | null {
  if (!option || typeof option.currentValue !== 'string') return null;
  const value = option.currentValue;
  return mapEffortValues(option).find((mapped) => mapped.value === value)?.effort ?? null;
}

export function findSpeedOption(options: readonly AcpConfigOption[]): AcpConfigOption | undefined {
  return options.find((option) => option.type === 'select' && option.category === 'speed')
    ?? options.find((option) => option.type === 'select' && option.id === 'speed');
}

export function offeredSpeeds(option: AcpConfigOption | undefined): ModelSpeed[] {
  return MODEL_SPEEDS.filter((speed) => option?.options.some((entry) => entry.value === speed));
}

export function currentFastMode(option: AcpConfigOption | undefined): FastMode {
  const speed = MODEL_SPEEDS.find((candidate) => candidate === option?.currentValue);
  return speed ? fastModeOfSpeed(speed) : false;
}

export function describeAcpModels(
  options: readonly AcpConfigOption[],
  observedDefaultEfforts?: ReadonlyMap<string, Effort | null>,
): ModelDescriptor[] {
  const modelOption = findModelOption(options);
  if (!modelOption) return [];
  const effortOption = findEffortOption(options);
  const effortMappings = mapEffortValues(effortOption);
  const speeds = normalizeModelSpeeds(offeredSpeeds(findSpeedOption(options)));
  const selected = typeof modelOption.currentValue === 'string' ? modelOption.currentValue : undefined;
  return modelOption.options.map((entry) => {
    const isSelected = entry.value === selected;
    const efforts = isSelected ? effortMappings.map((mapped) => mapped.effort) : [];
    let defaultEffort: Effort | null = null;
    let defaultEffortUnknown = false;
    if (isSelected && efforts.length > 0) {
      if (observedDefaultEfforts) {
        if (observedDefaultEfforts.has(entry.value)) {
          const observed = observedDefaultEfforts.get(entry.value) ?? null;
          defaultEffort = observed && efforts.includes(observed) ? observed : null;
        } else {
          defaultEffortUnknown = true;
        }
      } else {
        defaultEffort = currentEffort(effortOption);
      }
    }
    return {
      id: entry.value,
      displayName: entry.name,
      ...(entry.description ? { description: entry.description } : {}),
      ...(entry.group ? { group: entry.group } : {}),
      contextWindow: 0,
      efforts,
      defaultEffort,
      ...(isSelected ? {} : { effortsUnknown: true }),
      ...(defaultEffortUnknown ? { defaultEffortUnknown: true } : {}),
      supportsFastMode: isSelected && speeds?.includes('fast') === true,
      supportsUltrafastMode: isSelected && speeds?.includes('ultrafast') === true,
      ...(isSelected ? speeds ? { speeds } : {} : { speedsUnknown: true }),
    };
  });
}

export const ACP_COMPACT_COMMAND = 'compact';

export function buildAcpCapabilities(
  init: AcpInitializeResult,
  options: readonly AcpConfigOption[],
  agentCommands: ReadonlySet<string> = new Set(),
  observedDefaultEfforts?: ReadonlyMap<string, Effort | null>,
): Capabilities {
  const modelOption = findModelOption(options);
  const effortLevels: EffortDescriptor[] = mapEffortValues(findEffortOption(options))
    .map((mapped) => ({ id: mapped.effort, displayName: mapped.name }));
  const permissionModes = acpPermissionModes(options);
  const hasPlanMode = permissionModes.some((mode) => mode.id === 'plan');
  const { promptCapabilities } = init.agentCapabilities;
  return {
    switchModel: modelOption && modelOption.options.length > 0 ? SUPPORTED : SDK_MISSING,
    availableModels: describeAcpModels(options, observedDefaultEfforts),
    ...(modelOption ? {} : { availableModelsOmitted: true as const }),
    hasFastMode: normalizeModelSpeeds(offeredSpeeds(findSpeedOption(options))) !== undefined,
    effort: effortLevels.length > 0 ? SUPPORTED : SDK_MISSING,
    effortLevels,
    reasoningDisplay: ['full'],
    permissionModes,
    setPermissionModeMidSession: SUPPORTED,
    planMode: hasPlanMode ? SUPPORTED : SDK_MISSING,
    multimodal: {
      text: SUPPORTED,
      image: promptCapabilities.image ? SUPPORTED : SDK_MISSING,
      file: SUPPORTED,
    },
    fork: SDK_MISSING,
    rewind: SDK_MISSING,
    sessionTree: SDK_MISSING,
    abort: SUPPORTED,
    sameTurnSteer: init.steering ? SUPPORTED : SDK_MISSING,
    memory: { supported: SDK_MISSING },
    extraDirs: SUPPORTED,
    writableDirs: SUPPORTED,
    sessionHtmlExport: SDK_MISSING,
    manualCompact: agentCommands.has(ACP_COMPACT_COMMAND) ? SUPPORTED : SDK_MISSING,
    turnPermissionPolicy: {
      supported: init.permissionGate ? SUPPORTED : SDK_MISSING,
      unsupportedPermissionModes: ['bypassPermissions'],
    },
  };
}
