import { manageAppSettings } from '../app-settings/sections.js';
import type { AppSettingsWriteGuard } from '../app-settings/service.js';
import { inspectAppearanceSettings } from '../appearance-settings-store.js';
import { HostSettingsError } from './operations.js';
import { inspectAdditionalSettings } from './additional.js';
import { getSubagentModelSettingsStore } from '../maker-host/subagent-model-settings-store.js';
import { getAuxiliaryModelSettingsStore } from '../utility-model/auxiliary-model-settings-store.js';
import { desktopPreferenceExpected, desktopPreferencePatch, isDesktopPreferenceDomain } from './desktopPreferenceDomains.js';

const SECTION_OF = {
  appearance: 'appearance', gitSafety: 'git-safety', gitSafetyMode: 'git-safety', agentResource: 'agent-resources', memory: 'memory',
  subagentModel: 'subagent-models', auxiliaryModel: 'auxiliary-models',
  desktopGeneral: 'preferences', desktopChat: 'preferences', desktopNotifications: 'preferences',
} as const;
export type SectionDomain = keyof typeof SECTION_OF;
export const isSectionDomain = (domain: string): domain is SectionDomain => Object.hasOwn(SECTION_OF, domain);

const RESET_ONLY: Partial<Record<SectionDomain, readonly string[]>> = {
  gitSafety: ['autoSnapshotEnabled'], gitSafetyMode: ['mode'], auxiliaryModel: ['models'],
};

type Values = Record<string, unknown>;
function toSectionPatch(domain: SectionDomain, values: Values): Values {
  if (domain === 'gitSafety') return Object.hasOwn(values, 'autoSnapshotEnabled') ? { mode: values.autoSnapshotEnabled ? 'all-projects' : 'off' } : {};
  if (domain !== 'subagentModel' || !Object.hasOwn(values, 'claudeCode')) return values;
  const route = values.claudeCode as { providerId: string | null; modelId: string } | null;
  return { ...values, claudeCode: route?.modelId ?? null, claudeCodeProviderId: route?.providerId ?? null };
}

function currentRevision(domain: Exclude<SectionDomain, 'desktopGeneral' | 'desktopChat' | 'desktopNotifications'>): string | null {
  if (domain === 'appearance') return inspectAppearanceSettings().revision;
  try {
    if (domain === 'subagentModel') return getSubagentModelSettingsStore().inspect().revision;
    if (domain === 'auxiliaryModel') return getAuxiliaryModelSettingsStore().inspect().revision;
  } catch { return null; }
  return inspectAdditionalSettings(domain).revision;
}

function writeGuard(domain: SectionDomain, expectedRevision: string, before: { value: Values }) {
  let conflicted = false;
  const guard: AppSettingsWriteGuard = isDesktopPreferenceDomain(domain)
    ? { assertUnchanged() {}, expected: desktopPreferenceExpected(domain, before.value as never) }
    : { assertUnchanged() {
      if (currentRevision(domain) === expectedRevision) return;
      conflicted = true;
      throw new HostSettingsError('CONFLICT');
    } };
  return { guard, conflicted: () => conflicted };
}

async function run(input: Parameters<typeof manageAppSettings>[0], assertCurrent: () => void, check: ReturnType<typeof writeGuard>): Promise<void> {
  let result: Awaited<ReturnType<typeof manageAppSettings>>;
  let persisted = false;
  try {
    result = await manageAppSettings(input, async () => { assertCurrent(); }, { guard: check.guard, onPersisted: () => { persisted = true; } });
  } catch (error) {
    if (check.conflicted()) throw new HostSettingsError('CONFLICT');
    if (persisted) return;
    if (error instanceof HostSettingsError) throw error;
    const code = /^\[([A-Z_]+)\]/.exec(error instanceof Error ? error.message : '')?.[1];
    throw new HostSettingsError(code === 'INVALID_PARAMS' || code === 'CONFLICT' ? code : 'SAVE_FAILED');
  }
  if ('errorCode' in result) {
    throw new HostSettingsError(result.errorCode === 'INVALID_ARGS' ? 'INVALID_PARAMS' : result.errorCode === 'UNKNOWN_SETTINGS_SECTION' ? 'NOT_READY' : 'SAVE_FAILED');
  }
}

export async function commitThroughSection(
  domain: SectionDomain,
  change: { set: Values; clear: string[] },
  before: { value: Values; defaults: Values; customizedKeys: string[]; choices?: Record<string, Array<{ value: unknown; label: string }>> },
  assertCurrent: () => void,
  expectedRevision: string,
): Promise<void> {
  const section = SECTION_OF[domain];
  let values: Values;
  let check = writeGuard(domain, expectedRevision, before);
  if (change.clear.some(key => RESET_ONLY[domain]?.includes(key))) {
    await run({ operation: 'reset', section }, assertCurrent, check);
    values = { ...Object.fromEntries(before.customizedKeys.filter(key => !change.clear.includes(key)).map(key => [key, before.value[key]])), ...change.set };
    if (!isDesktopPreferenceDomain(domain)) check = writeGuard(domain, currentRevision(domain) ?? '', before);
  } else {
    values = { ...Object.fromEntries(change.clear.map(key => [key, before.defaults[key]])), ...change.set };
  }
  const patch = isDesktopPreferenceDomain(domain)
    ? desktopPreferencePatch(domain, values as never, before as never) : toSectionPatch(domain, values);
  if (Object.keys(patch).length) await run({ operation: 'update', section, patch }, assertCurrent, check);
}
