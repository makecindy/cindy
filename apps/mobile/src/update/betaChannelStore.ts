import AsyncStorage from '@react-native-async-storage/async-storage';

const LEGACY_STORAGE_KEY = 'cindy.mobile.update.beta';
const META_STORAGE_KEY = 'cindy.mobile.update.beta.meta.v1';
const META_VERSION = 1;

interface BetaMetaRecord {
  version: 1;
  userOverride: boolean | null;
  orgDefaultEnableBeta: boolean;
  legacyMigrationHold: boolean;
}

interface BetaState {
  userOverride: boolean | null;
  orgDefaultEnableBeta: boolean;
  legacyMigrationHold: boolean;
}

const EMPTY: BetaState = {
  userOverride: null,
  orgDefaultEnableBeta: false,
  legacyMigrationHold: true,
};

let state: BetaState = { ...EMPTY };
let hasPersistedMeta = false;
let migrationBlocked = false;
let hydrated = false;
let hydratePromise: Promise<boolean> | null = null;
let mutationQueue: Promise<void> = Promise.resolve();
const listeners = new Set<() => void>();

function notifyListeners(): void {
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
    }
  }
}

function enqueueMutation(operation: () => Promise<void>): Promise<void> {
  const run = mutationQueue.then(operation, operation);
  mutationQueue = run.catch(() => undefined);
  return run;
}

function effectiveBeta(value: BetaState): boolean {
  if (value.userOverride !== null) return value.userOverride;
  if (value.legacyMigrationHold) return false;
  return value.orgDefaultEnableBeta;
}

function publicState(): { enableBeta: boolean; isCustomized: boolean } {
  return {
    enableBeta: effectiveBeta(state),
    isCustomized: state.userOverride !== null || state.legacyMigrationHold,
  };
}

function parseMeta(raw: string | null): BetaState | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const record = parsed as Partial<BetaMetaRecord>;
    if (
      record.version !== META_VERSION ||
      (record.userOverride !== null && typeof record.userOverride !== 'boolean') ||
      typeof record.orgDefaultEnableBeta !== 'boolean' ||
      typeof record.legacyMigrationHold !== 'boolean'
    ) return null;
    return {
      userOverride: record.userOverride,
      orgDefaultEnableBeta: record.orgDefaultEnableBeta,
      legacyMigrationHold: record.legacyMigrationHold,
    };
  } catch {
    return null;
  }
}

function metaPayload(value: BetaState): string {
  const record: BetaMetaRecord = {
    version: META_VERSION,
    userOverride: value.userOverride,
    orgDefaultEnableBeta: value.orgDefaultEnableBeta,
    legacyMigrationHold: value.legacyMigrationHold,
  };
  return JSON.stringify(record);
}

async function persist(value: BetaState): Promise<void> {
  await AsyncStorage.setItem(META_STORAGE_KEY, metaPayload(value));
  try {
    if (effectiveBeta(value)) await AsyncStorage.setItem(LEGACY_STORAGE_KEY, 'true');
    else await AsyncStorage.removeItem(LEGACY_STORAGE_KEY);
  } catch {
  }
}

function hydrateBetaChannelInternal(notify: boolean): Promise<boolean> {
  if (hydrated) return Promise.resolve(effectiveBeta(state));
  if (hydratePromise) return hydratePromise;
  hydratePromise = Promise.all([
    AsyncStorage.getItem(META_STORAGE_KEY),
    AsyncStorage.getItem(LEGACY_STORAGE_KEY),
  ])
    .then(([metaRaw, legacyRaw]) => {
      const meta = parseMeta(metaRaw);
      if (meta) {
        state = meta;
        hasPersistedMeta = true;
        migrationBlocked = false;
      } else if (metaRaw === null && legacyRaw === 'true') {
        state = { userOverride: true, orgDefaultEnableBeta: false, legacyMigrationHold: false };
        hasPersistedMeta = false;
        migrationBlocked = false;
      } else {
        state = { ...EMPTY };
        hasPersistedMeta = false;
        migrationBlocked = metaRaw !== null || legacyRaw !== null;
      }
      hydrated = true;
      if (notify) notifyListeners();
      return effectiveBeta(state);
    })
    .catch(() => {
      state = { ...EMPTY };
      hasPersistedMeta = false;
      migrationBlocked = true;
      hydrated = true;
      if (notify) notifyListeners();
      return false;
    })
    .finally(() => {
      hydratePromise = null;
    });
  return hydratePromise;
}

export function hydrateBetaChannel(): Promise<boolean> {
  return hydrateBetaChannelInternal(true);
}

export function isBetaChannel(): boolean {
  return hydrated && effectiveBeta(state);
}

export function readBetaChannelState(): { enableBeta: boolean; isCustomized: boolean } {
  return publicState();
}

export function subscribeBetaChannel(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export async function prepareBetaChannelForDevice(input: {
  hadExistingDeviceId: boolean;
}): Promise<void> {
  await hydrateBetaChannel();
  await enqueueMutation(async () => {
    if (hasPersistedMeta || migrationBlocked) return;
    const next: BetaState = {
      ...state,
      legacyMigrationHold: input.hadExistingDeviceId ? state.legacyMigrationHold : false,
    };
    await persist(next);
    state = next;
    hasPersistedMeta = true;
    notifyListeners();
  });
}

export async function syncBetaChannel(next: boolean): Promise<void> {
  const value = next === true;
  await hydrateBetaChannelInternal(false);
  await enqueueMutation(async () => {
    const nextState: BetaState = {
      ...state,
      userOverride: value,
      legacyMigrationHold: false,
    };
    await persist(nextState);
    state = nextState;
    hasPersistedMeta = true;
    migrationBlocked = false;
    notifyListeners();
  });
}

export function enableUncustomizedBetaChannel(
  shouldWrite: () => boolean = () => true,
): Promise<boolean> {
  let wrote = false;
  return enqueueMutation(async () => {
    if (!shouldWrite() || state.userOverride !== null || state.legacyMigrationHold || effectiveBeta(state)) {
      return;
    }
    const nextState: BetaState = { ...state, orgDefaultEnableBeta: true };
    await persist(nextState);
    state = nextState;
    hasPersistedMeta = true;
    migrationBlocked = false;
    wrote = true;
    notifyListeners();
  }).then(() => wrote);
}

export const __testing = {
  storageKey: LEGACY_STORAGE_KEY,
  metaStorageKey: META_STORAGE_KEY,
  async resetMemory(): Promise<void> {
    await mutationQueue.catch(() => undefined);
    state = { ...EMPTY };
    hasPersistedMeta = false;
    migrationBlocked = false;
    hydrated = false;
    hydratePromise = null;
    mutationQueue = Promise.resolve();
    listeners.clear();
  },
  readState: () => ({ ...state }),
  hasPersistedMeta: () => hasPersistedMeta,
  migrationBlocked: () => migrationBlocked,
};
