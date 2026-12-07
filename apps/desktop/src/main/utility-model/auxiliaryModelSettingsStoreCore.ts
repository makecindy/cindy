/**
 * The auxiliary-model settings file and its one-shot legacy migration, shared by Desktop
 * and the Node Host. Moved verbatim from auxiliary-model-settings-store.ts, which now builds
 * the Desktop instance. The unscoped userData directory and the two legacy-namespace checks
 * of ownerNamespaceMigration.ts arrive as ports; every other import is unchanged. Each
 * launcher creates one instance holding the former module state.
 */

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
  type OverrideSettingsState,
} from '../maker-host/override-settings-file.js';
import { validateAdditionalSettingsOverrides } from '../../shared/settingsEditableCatalog.js';
import { inspectSettingsJson } from '../maker-host/inspect-settings-json.js';
import { validateOptionalSettingsFields, type SettingsFileInspection } from '../maker-host/settings-inspection.js';

/** The Desktop-only reads, resolved by each launcher. */
export interface AuxiliaryModelSettingsStorePorts {
  /** The unscoped userData directory (Desktop: Electron's userData path). */
  app: { getPath(name: 'userData'): string };
  /** Desktop: ownerNamespaceMigration.ts, with its default arguments. */
  hasExclusiveSharedLegacyUserDataAccess(): boolean;
  hasLegacyOwnerNamespaceClaim(ownerId: string): boolean;
  /** Keep an unreadable settings file instead of deleting it (the Node Host; Desktop leaves it unset). */
  preserveUnreadableFile?: boolean;
  /**
   * Write guard checked before the directory is created, before each lock attempt and in the same
   * synchronous step as the commit (the Node Host: its profile hold). Desktop leaves it unset.
   */
  assertWritable?(): void;
}

/** One instance per launcher; the former module state lives in it. */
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
  // Vite replaces complete `process.env.XDT_*` expressions in the main bundle.
  // Keep these direct reads in the migration module instead of relying on the
  // runtime `process.env` object, which may not contain build-time injections.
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
  // Match the legacy VoiceInputModelSelection precedence: utility file,
  // refiner file, utility env, refiner env. In particular, an old file may
  // only pin the provider while XDT_UTILITY_MODEL_PROVIDER_CHAIN supplies the
  // fallback tail.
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

  // Preserve known model aliases as their exact profile key. This keeps the
  // old `litellm` + `qwen/qwen3.6-plus` form on the same credential transport
  // without freezing the provider's default model.
  const modelAlias = resolveUtilityModelProviderKindAlias(model);
  if (
    modelAlias &&
    isUtilityModelProviderKind(effectiveProviderRef) &&
    getUtilityModelProfile(effectiveProviderRef).transport ===
      getUtilityModelProfile(modelAlias).transport
  ) {
    return modelAlias;
  }

  // Unknown model ids can still be represented as an exact catalog route. The
  // active catalog remains the final availability gate at dispatch time.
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

/**
 * A voice/utility file counts as customized only when the user (or an old
 * settings page) wrote a non-empty refiner/utility chain or a non-empty head.
 * Sparse empty strings are the product default, not an override.
 */
function legacyVoiceOverrideRefs(
  raw: Record<string, unknown> | null,
  env: NodeJS.ProcessEnv = readDefaultLegacyMigrationEnv(),
): string[] {
  // Environment variables remain a live escape hatch. Only migrate when the
  // legacy file itself contains a voice/utility override; otherwise the new
  // resolver continues to return source: 'env' on every read.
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

  // The legacy resolver always supplied the default provider as the head when
  // only a provider chain was configured. Preserve that ordering during the
  // one-shot migration instead of promoting the first fallback to primary.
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
    // Empty legacy pins should be cleared as well, otherwise the generic store
    // would keep reporting those obsolete keys as a customization.
    return { models: [], markVoiceMigrationComplete: false };
  }
  return null;
}

let pendingLegacyMigration: Promise<void> | null = null;

function scheduleLegacyMigration(): void {
  if (pendingLegacyMigration) return;
  const ownerScopeKey = activeOwnerScopeKey();
  pendingLegacyMigration = (async () => {
    // The legacy settings file is also read by older primary builds. A
    // passive or concurrently running instance must not rewrite its schema
    // underneath them; the next exclusive read will retry this idempotent
    // migration.
    if (!hasExclusiveSharedLegacyUserDataAccess()) {
      log.info('legacy auxiliary model migration deferred: shared userData is not exclusive');
      return;
    }
    let markVoiceMigrationComplete = false;
    await store.updateAtomic(() => {
      // The lock serializes writers but does not prove that this process is
      // still the only reader of the shared legacy schema. Re-check after
      // acquiring it; an older primary may have started while we waited.
      if (!hasExclusiveSharedLegacyUserDataAccess()) return {};
      // Re-read under the same lock immediately before writing. A concurrent
      // settings save wins; stale migration data is never written over it.
      const currentPlan = readLegacyMigrationPlan();
      if (!currentPlan) return {};
      markVoiceMigrationComplete = currentPlan.markVoiceMigrationComplete;
      return { models: currentPlan.models };
    });
    // The marker is deliberately written after the target settings file has
    // committed. If this process exits before this point, the persisted
    // `models` array makes the migration idempotent and retry-safe. Never
    // write the marker into a different owner after a session switch.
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

/**
 * One-shot on-disk migration:
 * - old dual pins (title + recommendation) collapse into `models`, title first
 * - if auxiliary was never customized, a customized voice/utility chain moves in
 * - both customized → auxiliary wins; the legacy voice file is left untouched
 *   so older clients and passive instances can continue reading it
 */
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
  // Cloud settings reads only; ordinary writes are unchanged.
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

/** Hot-path read; an external config edit becomes visible without restarting. */
function readAuxiliaryModelSettings(): AuxiliaryModelSettings {
  return load().value;
}

function readAuxiliaryModelSettingsState(): OverrideSettingsState<AuxiliaryModelSettings> {
  return load();
}

function isAuxiliaryModelCustomized(): boolean {
  return readAuxiliaryModelSettings().models.length > 0;
}

/** Owner-scoped atomic write; empty `models` removes the override file. */
async function writeAuxiliaryModelSettingsPatch(
  patch: AuxiliaryModelSettingsPatch,
  beforeWrite?: () => void,
): Promise<void> {
  await store.updateAtomic(() => {
    beforeWrite?.();
    if (patch.models?.length === 0) {
      // Seal a pending legacy migration under the same lock as the reset.
      const legacyVoice =
        hasLegacyVoiceMigrationMarker() ||
        legacyVoiceOverrideRefs(readJsonObject(ownerVoiceModelsPath())).length > 0 ||
        legacyVoiceOverrideRefs(readClaimedUnscopedVoiceModels()).length > 0;
      if (legacyVoice) markLegacyVoiceMigrationComplete();
    }
    return patch;
  });
  log.info('auxiliary model settings written', {
    customizedKeys: store.readState().customizedKeys,
    models: store.read().models.length,
  });
}

async function resetAuxiliaryModelSettings(): Promise<AuxiliaryModelSettings> {
  return store.updateAtomic(() => {
    // Keep this decision under the same settings lock as reset. Otherwise a
    // pending migration could reacquire the lock after reset and resurrect the
    // legacy voice chain that the user just cleared.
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

/** New-computer setup: values the user changed here (docs/product-rules/new-device-setup-migration.md). */
const auxiliaryModelPortableSettings = portableOverrideSettings(store);

/** 只观察保存事实：不自动迁移，不加载环境 override、动态目录或凭据。 */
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
    // 只观察旧数据的现有归属；不得调用会探测独占状态的迁移判据。
    if (!options.isLegacyOwnerNamespaceClaimedByOtherOwner(options.ownerId, options.userDataPath)) {
      const unscoped = inspectVoice(path.join(options.userDataPath, VOICE_INPUT_MODELS_FILE));
      if (unscoped.status !== 'ready') return unscoped;
      if (hasLegacyVoiceFileOverride(unscoped.raw)) {
        // 即使已归属当前 owner，旧语音链仍须完成显式领域迁移才能成为新设置正本。
        // 未归属或属于其他 owner 的值不能冒充当前 owner 的设置。
        return { status: 'migrationPending' };
      }
    }
  }
  return { status: 'ready', value: current.value, sources: { models: 'default' } };
}

/** Internal Host settings adapter; uses the native persistence and revision lock. */
function getAuxiliaryModelSettingsStore() { return store; }

return { migrateLegacyAuxiliaryModelSettings, readAuxiliaryModelSettings, readAuxiliaryModelSettingsState, isAuxiliaryModelCustomized, writeAuxiliaryModelSettingsPatch, resetAuxiliaryModelSettings, __testing, auxiliaryModelPortableSettings, inspectAuxiliaryModelSettings, getAuxiliaryModelSettingsStore };
}
