import fs from 'node:fs';
import path from 'node:path';

import {
  AUXILIARY_MODEL_SETTINGS_DEFAULTS,
  normalizeAuxiliaryModelList,
  normalizeAuxiliaryModelRef,
  type AuxiliaryModelSettings,
  type AuxiliaryModelSettingsPatch,
} from '../../shared/auxiliaryModelSettings.js';
import { encodeCatalogModelPin } from '../../shared/catalogModelPin.js';
import {
  getUtilityModelProfile,
  isUtilityModelProviderKind,
  resolveUtilityModelProviderKindAlias,
} from '../../shared/utilityModelProfiles.js';
import {
  activeOwnerScopeKey,
  getActiveAppSession,
  ownerScopedUserDataPath,
} from '../appSessionState.js';
import { desktopMakerLogger } from '../maker-host/logger-adapter.js';
import {
  createOverrideSettingsFile,
  portableOverrideSettings,
  type LockedPublication,
  type OverrideSettingsState,
} from '../maker-host/override-settings-file.js';
import { validateAdditionalSettingsOverrides } from '../../shared/settingsEditableCatalog.js';
import { inspectSettingsJson } from '../maker-host/inspect-settings-json.js';
import { validateOptionalSettingsFields, type SettingsFileInspection } from '../maker-host/settings-inspection.js';

export interface AuxiliaryModelSettingsStorePorts {
  app: { getPath(name: 'userData'): string };
  hasExclusiveSharedLegacyUserDataAccess(): boolean;
  hasLegacyOwnerNamespaceClaim(ownerId: string): boolean;
  preserveUnreadableFile?: boolean;
  assertWritable?(): void;
}

export function createAuxiliaryModelSettingsStore(ports: AuxiliaryModelSettingsStorePorts) {
const { app, hasExclusiveSharedLegacyUserDataAccess, hasLegacyOwnerNamespaceClaim } = ports;

const log = desktopMakerLogger.child('auxiliary-model-settings-store');
const VOICE_INPUT_MODELS_FILE = 'voice-input-models.json';
const AUXILIARY_MODEL_MIGRATION_FILE = 'auxiliary-model-settings-migration.json';

function settingsFilePath(): string {
  return ownerScopedUserDataPath('auxiliary-model-settings.json');
}

function ownerVoiceModelsPath(): string {
  return ownerScopedUserDataPath(VOICE_INPUT_MODELS_FILE);
}

function unscopedVoiceModelsPath(): string {
  return path.join(app.getPath('userData'), VOICE_INPUT_MODELS_FILE);
}

function readDefaultLegacyMigrationEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    XDT_UTILITY_MODEL_PROVIDER: process.env.XDT_UTILITY_MODEL_PROVIDER,
    XDT_UTILITY_MODEL: process.env.XDT_UTILITY_MODEL,
    XDT_UTILITY_MODEL_PROVIDER_CHAIN: process.env.XDT_UTILITY_MODEL_PROVIDER_CHAIN,
    XDT_VOICE_INPUT_REFINER_PROVIDER: process.env.XDT_VOICE_INPUT_REFINER_PROVIDER,
    XDT_VOICE_INPUT_REFINER_MODEL: process.env.XDT_VOICE_INPUT_REFINER_MODEL,
    XDT_VOICE_INPUT_REFINER_PROVIDER_CHAIN: process.env.XDT_VOICE_INPUT_REFINER_PROVIDER_CHAIN,
  };
}

function migrationStatePath(): string {
  return ownerScopedUserDataPath(AUXILIARY_MODEL_MIGRATION_FILE);
}

function readClaimedUnscopedVoiceModels(): Record<string, unknown> | null {
  const session = getActiveAppSession();
  if (session.mode !== 'cloud' || !session.dataOwnerId) return null;
  if (!hasLegacyOwnerNamespaceClaim(session.dataOwnerId)) return null;
  return readJsonObject(unscopedVoiceModelsPath());
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readJsonObject(filePath: string): Record<string, unknown> | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function hasLegacyVoiceMigrationMarker(): boolean {
  return readJsonObject(migrationStatePath())?.legacyVoiceMigrationCompleted === true;
}

function markLegacyVoiceMigrationComplete(): void {
  const file = migrationStatePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    `${JSON.stringify({ legacyVoiceMigrationCompleted: true }, null, 2)}\n`,
    'utf-8',
  );
}

function collectUniqueRefs(values: Array<string | null>): string[] {
  const models: string[] = [];
  for (const value of values) {
    if (!value || models.includes(value)) continue;
    models.push(value);
  }
  return models;
}

function refFromUnknown(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const catalogOrProfile = normalizeAuxiliaryModelRef(trimmed);
  if (catalogOrProfile) return catalogOrProfile;
  const alias = resolveUtilityModelProviderKindAlias(trimmed);
  return alias && isUtilityModelProviderKind(alias) ? alias : null;
}

function refsFromUnknownList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return collectUniqueRefs(value.map((entry) => refFromUnknown(entry)));
}

function readLegacyStringList(
  raw: Record<string, unknown>,
  key: 'utilityModelProviderChain' | 'refinerProviderChain',
): string[] | undefined {
  const value = raw[key];
  if (!Array.isArray(value)) return undefined;
  const entries = value
    .filter((entry): entry is string => typeof entry === 'string')
    .map((entry) => entry.trim())
    .filter(Boolean);
  return entries.length > 0 ? entries : undefined;
}

function splitCommaList(value: string | undefined): string[] | undefined {
  const entries = (value ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  return entries.length > 0 ? entries : undefined;
}

function firstNonBlankString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value !== 'string') continue;
    const trimmed = value.trim();
    if (trimmed) return trimmed;
  }
  return undefined;
}

function hasLegacyVoiceFileOverride(raw: Record<string, unknown> | null): boolean {
  if (!raw) return false;
  return Boolean(
    firstNonBlankString(
      raw.utilityModelProvider,
      raw.utilityModel,
      raw.refinerProvider,
      raw.refinerModel,
    ) ||
    readLegacyStringList(raw, 'utilityModelProviderChain')?.length ||
    readLegacyStringList(raw, 'refinerProviderChain')?.length,
  );
}

function legacyVoiceHeadRef(
  raw: Record<string, unknown>,
  env: NodeJS.ProcessEnv = readDefaultLegacyMigrationEnv(),
): string | null {
  const providerValue = firstNonBlankString(
    raw.utilityModelProvider,
    raw.refinerProvider,
    env.XDT_UTILITY_MODEL_PROVIDER,
    env.XDT_VOICE_INPUT_REFINER_PROVIDER,
  );
  const providerRef = refFromUnknown(providerValue);
  const model = firstNonBlankString(
    raw.utilityModel,
    raw.refinerModel,
    env.XDT_UTILITY_MODEL,
    env.XDT_VOICE_INPUT_REFINER_MODEL,
  );
  if (!providerRef && !model) return null;
  const effectiveProviderRef = providerRef ?? resolveUtilityModelProviderKindAlias('');
  if (!effectiveProviderRef) return null;
  if (!model) return effectiveProviderRef;

  const modelAlias = resolveUtilityModelProviderKindAlias(model);
  if (
    modelAlias &&
    isUtilityModelProviderKind(effectiveProviderRef) &&
    getUtilityModelProfile(effectiveProviderRef).transport ===
      getUtilityModelProfile(modelAlias).transport
  ) {
    return modelAlias;
  }

  if (isUtilityModelProviderKind(effectiveProviderRef)) {
    const profile = getUtilityModelProfile(effectiveProviderRef);
    return normalizeAuxiliaryModelRef(
      encodeCatalogModelPin({
        providerId: profile.transport === 'codex-responses' ? 'openai' : 'xd',
        agentKind: 'codex',
        model,
      }),
    );
  }
  return effectiveProviderRef;
}

function legacyVoiceOverrideRefs(
  raw: Record<string, unknown> | null,
  env: NodeJS.ProcessEnv = readDefaultLegacyMigrationEnv(),
): string[] {
  if (!hasLegacyVoiceFileOverride(raw)) return [];
  const source = raw ?? {};
  const head = legacyVoiceHeadRef(source, env);
  const rawChain =
    readLegacyStringList(source, 'utilityModelProviderChain') ??
    readLegacyStringList(source, 'refinerProviderChain') ??
    splitCommaList(env.XDT_UTILITY_MODEL_PROVIDER_CHAIN) ??
    splitCommaList(env.XDT_VOICE_INPUT_REFINER_PROVIDER_CHAIN);
  const chain = refsFromUnknownList(rawChain);
  const refs = collectUniqueRefs([head, ...chain]);
  const hasExplicitHead = Boolean(
    firstNonBlankString(
      source.utilityModelProvider,
      env.XDT_UTILITY_MODEL_PROVIDER,
      source.refinerProvider,
      env.XDT_VOICE_INPUT_REFINER_PROVIDER,
    ) ||
    firstNonBlankString(
      source.utilityModel,
      env.XDT_UTILITY_MODEL,
      source.refinerModel,
      env.XDT_VOICE_INPUT_REFINER_MODEL,
    ),
  );
  const hasExplicitChain = Boolean(rawChain?.length);
  if (!hasExplicitHead && !hasExplicitChain) return [];
  if (head || !hasExplicitChain) return refs;

  const defaultHead = resolveUtilityModelProviderKindAlias('');
  return collectUniqueRefs([defaultHead, ...refs]);
}

type LegacyMigrationPlan = {
  models: string[];
  markVoiceMigrationComplete: boolean;
};

function readLegacyMigrationPlan(): LegacyMigrationPlan | null {
  const file = settingsFilePath();
  const raw = readJsonObject(file);

  if (raw && Array.isArray(raw.models)) return null;

  const fromOldPins = raw
    ? collectUniqueRefs([
        normalizeAuxiliaryModelRef(raw.sessionTitleModel),
        normalizeAuxiliaryModelRef(raw.promptRecommendationModel),
      ])
    : [];

  const legacyVoiceMigrationCompleted = hasLegacyVoiceMigrationMarker();
  const ownerVoice = legacyVoiceMigrationCompleted
    ? []
    : legacyVoiceOverrideRefs(readJsonObject(ownerVoiceModelsPath()));
  const unscopedVoice =
    ownerVoice.length > 0 || legacyVoiceMigrationCompleted
      ? []
      : legacyVoiceOverrideRefs(readClaimedUnscopedVoiceModels());
  const fromVoice = (ownerVoice.length > 0 ? ownerVoice : unscopedVoice).slice(0, 3);

  if (fromOldPins.length > 0) {
    return {
      models: fromOldPins,
      markVoiceMigrationComplete: fromVoice.length > 0,
    };
  }

  if (legacyVoiceMigrationCompleted) return null;
  if (fromVoice.length > 0) {
    return { models: fromVoice, markVoiceMigrationComplete: true };
  }
  if (raw && ('sessionTitleModel' in raw || 'promptRecommendationModel' in raw)) {
    return { models: [], markVoiceMigrationComplete: false };
  }
  return null;
}

let pendingLegacyMigration: Promise<void> | null = null;

function scheduleLegacyMigration(): void {
  if (pendingLegacyMigration) return;
  const ownerScopeKey = activeOwnerScopeKey();
  pendingLegacyMigration = (async () => {
    if (!hasExclusiveSharedLegacyUserDataAccess()) {
      log.info('legacy auxiliary model migration deferred: shared userData is not exclusive');
      return;
    }
    let markVoiceMigrationComplete = false;
    await store.updateAtomic(() => {
      if (!hasExclusiveSharedLegacyUserDataAccess()) return {};
      const currentPlan = readLegacyMigrationPlan();
      if (!currentPlan) return {};
      markVoiceMigrationComplete = currentPlan.markVoiceMigrationComplete;
      return { models: currentPlan.models };
    });
    if (markVoiceMigrationComplete && activeOwnerScopeKey() === ownerScopeKey) {
      markLegacyVoiceMigrationComplete();
    }
  })()
    .catch((error) => {
      log.warn('legacy auxiliary model migration failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    })
    .finally(() => {
      pendingLegacyMigration = null;
    });
}

function migrateLegacyAuxiliaryModelSettings(): void {
  if (readLegacyMigrationPlan()) scheduleLegacyMigration();
}

function normalize(raw: unknown): AuxiliaryModelSettings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...AUXILIARY_MODEL_SETTINGS_DEFAULTS };
  }
  const input = raw as Record<string, unknown>;
  if (Array.isArray(input.models)) {
    return { models: normalizeAuxiliaryModelList(input.models) };
  }
  return {
    models: collectUniqueRefs([
      normalizeAuxiliaryModelRef(input.sessionTitleModel),
      normalizeAuxiliaryModelRef(input.promptRecommendationModel),
    ]),
  };
}

const store = createOverrideSettingsFile<AuxiliaryModelSettings>({
  filePath: settingsFilePath,
  defaults: AUXILIARY_MODEL_SETTINGS_DEFAULTS,
  normalize,
  validateOverrides: raw => validateAdditionalSettingsOverrides('auxiliaryModel', raw),
  log,
  label: 'auxiliary model',
  scopeKey: activeOwnerScopeKey,
  maxBytes: 4 * 1024,
  ...(ports.preserveUnreadableFile ? { preserveUnreadableFile: true } : {}),
  ...(ports.assertWritable ? { assertWritable: () => ports.assertWritable!() } : {}),
  mergeOverrides: ({ patch, next, defaults, overrides }) => {
    const nextOverrides = { ...overrides };
    for (const key of Object.keys(patch) as Array<keyof AuxiliaryModelSettings>) {
      const normalizedValue = next[key];
      if (JSON.stringify(normalizedValue) === JSON.stringify(defaults[key])) {
        delete nextOverrides[String(key)];
      } else {
        nextOverrides[String(key)] = normalizedValue;
      }
    }
    if ('models' in patch) {
      delete nextOverrides.sessionTitleModel;
      delete nextOverrides.promptRecommendationModel;
    }
    return nextOverrides;
  },
});

function load(): OverrideSettingsState<AuxiliaryModelSettings> {
  store.invalidateIfChanged();
  const state = store.readState();
  const plan = readLegacyMigrationPlan();
  if (!plan) return state;
  scheduleLegacyMigration();
  return {
    ...state,
    value: { models: plan.models },
    isCustomized: plan.models.length > 0,
    customizedKeys: plan.models.length > 0 ? ['models'] : [],
  };
}

function readAuxiliaryModelSettings(): AuxiliaryModelSettings {
  return load().value;
}

function readAuxiliaryModelSettingsState(): OverrideSettingsState<AuxiliaryModelSettings> {
  return load();
}

function isAuxiliaryModelCustomized(): boolean {
  return readAuxiliaryModelSettings().models.length > 0;
}

async function writeAuxiliaryModelSettingsPatch(
  input: AuxiliaryModelSettingsPatch | ((current: OverrideSettingsState<AuxiliaryModelSettings>) => AuxiliaryModelSettingsPatch | null),
  beforeWrite?: () => void,
  publishLocked?: LockedPublication,
): Promise<boolean> {
  const unchanged = Symbol('unchanged');
  const written = await store.updateAtomic((current) => {
    beforeWrite?.();
    const patch = typeof input === 'function' ? input(current) : input;
    if (patch === null) throw unchanged;
    if (patch.models?.length === 0) {
      const legacyVoice =
        hasLegacyVoiceMigrationMarker() ||
        legacyVoiceOverrideRefs(readJsonObject(ownerVoiceModelsPath())).length > 0 ||
        legacyVoiceOverrideRefs(readClaimedUnscopedVoiceModels()).length > 0;
      if (legacyVoice) markLegacyVoiceMigrationComplete();
    }
    return patch;
  }, publishLocked ? { publishLocked } : undefined).then(() => true, (error: unknown) => {
    if (error === unchanged) return false;
    throw error;
  });
  if (!written) return false;
  log.info('auxiliary model settings written', {
    customizedKeys: store.readState().customizedKeys,
    models: store.read().models.length,
  });
  return true;
}

async function resetAuxiliaryModelSettings(): Promise<AuxiliaryModelSettings> {
  return store.updateAtomic(() => {
    const legacyVoice =
      hasLegacyVoiceMigrationMarker() ||
      legacyVoiceOverrideRefs(readJsonObject(ownerVoiceModelsPath())).length > 0 ||
      legacyVoiceOverrideRefs(readClaimedUnscopedVoiceModels()).length > 0;
    if (legacyVoice) markLegacyVoiceMigrationComplete();
    return { models: [] };
  });
}

const __testing = {
  normalize,
  migrateLegacyAuxiliaryModelSettings,
  legacyVoiceOverrideRefs,
  flushLegacyMigration: async () => {
    await pendingLegacyMigration;
  },
};

const auxiliaryModelPortableSettings = portableOverrideSettings(store);

function inspectAuxiliaryModelSettings(options: {
  ownerRoot: string;
  userDataPath: string;
  ownerId: string;
  isLegacyOwnerNamespaceClaimedByOtherOwner(ownerId: string, userDataPath: string): boolean;
}): SettingsFileInspection<AuxiliaryModelSettings> {
  const current = inspectSettingsJson(path.join(options.ownerRoot, 'auxiliary-model-settings.json'), (raw) => {
    const ref = (value: unknown) => typeof value === 'string' && normalizeAuxiliaryModelRef(value) !== null;
    validateOptionalSettingsFields(raw, {
      models: (value) => Array.isArray(value) && value.every(ref),
      sessionTitleModel: (value) => value === null || value === '' || ref(value),
      promptRecommendationModel: (value) => value === null || value === '' || ref(value),
    });
    return normalize(raw);
  }, 4 * 1024);
  if (current.status !== 'ready') return current;
  if (Object.hasOwn(current.raw, 'models')) {
    return { status: 'ready', value: current.value, sources: { models: 'override' } };
  }
  if (Object.hasOwn(current.raw, 'sessionTitleModel') || Object.hasOwn(current.raw, 'promptRecommendationModel')) {
    return { status: 'ready', value: current.value,
      sources: { models: current.value.models.length > 0 ? 'override' : 'unknown' } };
  }
  const marker = inspectSettingsJson(path.join(options.ownerRoot, AUXILIARY_MODEL_MIGRATION_FILE), (raw) => {
    validateOptionalSettingsFields(raw, { legacyVoiceMigrationCompleted: (value) => typeof value === 'boolean' });
    return raw;
  }, 4 * 1024);
  if (marker.status !== 'ready') return marker;
  if (marker.raw.legacyVoiceMigrationCompleted !== true) {
    const inspectVoice = (file: string) => inspectSettingsJson(file, (raw) => {
      const string = (value: unknown) => value === null || typeof value === 'string';
      const list = (value: unknown) => value === null || (Array.isArray(value) && value.every((item) => typeof item === 'string'));
      validateOptionalSettingsFields(raw, {
        utilityModelProvider: string, utilityModel: string, refinerProvider: string, refinerModel: string,
        utilityModelProviderChain: list, refinerProviderChain: list,
      });
      return raw;
    });
    const ownerVoice = inspectVoice(path.join(options.ownerRoot, VOICE_INPUT_MODELS_FILE));
    if (ownerVoice.status !== 'ready') return ownerVoice;
    if (hasLegacyVoiceFileOverride(ownerVoice.raw)) return { status: 'migrationPending' };
    if (!options.isLegacyOwnerNamespaceClaimedByOtherOwner(options.ownerId, options.userDataPath)) {
      const unscoped = inspectVoice(path.join(options.userDataPath, VOICE_INPUT_MODELS_FILE));
      if (unscoped.status !== 'ready') return unscoped;
      if (hasLegacyVoiceFileOverride(unscoped.raw)) {
        return { status: 'migrationPending' };
      }
    }
  }
  return { status: 'ready', value: current.value, sources: { models: 'default' } };
}

function getAuxiliaryModelSettingsStore() { return store; }

return { migrateLegacyAuxiliaryModelSettings, readAuxiliaryModelSettings, readAuxiliaryModelSettingsState, isAuxiliaryModelCustomized, writeAuxiliaryModelSettingsPatch, resetAuxiliaryModelSettings, __testing, auxiliaryModelPortableSettings, inspectAuxiliaryModelSettings, getAuxiliaryModelSettingsStore };
}
