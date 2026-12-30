import fs from 'node:fs';
import path from 'node:path';
import type { OrcaPeerCollabSettingsView } from '@cindy/maker-shared/orca-peer-board-sync';

export type OrcaPeerCollabSettingsReadStatus = 'ok' | 'missing' | 'unreadable' | 'corrupt';

export interface OrcaPeerCollabSettings {
  enabled: boolean;
  disableEpoch?: number;
}

export interface OrcaPeerCollabSettingsState {
  settings: OrcaPeerCollabSettings;
  isCustomized: boolean;
  disableEpoch: number;
  readStatus?: OrcaPeerCollabSettingsReadStatus;
}

export interface OrcaPeerCollabDisableEpochState {
  ok: boolean;
  readStatus: OrcaPeerCollabSettingsReadStatus;
  envMode: 'on' | 'off' | 'unset';
  effectiveEnabled: boolean;
  userDisabled: boolean;
  disableEpoch: number;
}

export const ORCA_PEER_COLLAB_SETTINGS_FILENAME = 'orca-peer-collab-settings.json';
export const DEFAULT_ORCA_PEER_COLLAB_SETTINGS: Readonly<OrcaPeerCollabSettings> = Object.freeze({
  enabled: false,
});

function createCorruptSettingsError(message: string): NodeJS.ErrnoException {
  const err = new Error(message) as NodeJS.ErrnoException;
  err.code = 'ORCA_SETTINGS_CORRUPT';
  return err;
}

function normalizeDisableEpoch(raw: unknown): number {
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 0) {
    return raw;
  }
  return 0;
}

export function normalizeOrcaPeerCollabSettings(raw: unknown): OrcaPeerCollabSettings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_ORCA_PEER_COLLAB_SETTINGS };
  }
  const obj = raw as Record<string, unknown>;
  return {
    enabled: typeof obj.enabled === 'boolean' ? obj.enabled : DEFAULT_ORCA_PEER_COLLAB_SETTINGS.enabled,
  };
}

export function resolveOrcaPeerCollabEnvMode(
  envValue: string | undefined = process.env.CINDY_ORCA_PEER_COLLAB,
): 'on' | 'off' | 'unset' {
  if (envValue === '1') return 'on';
  if (envValue === '0') return 'off';
  return 'unset';
}

export function resolveOrcaPeerCollabEffectiveEnabled(
  state: OrcaPeerCollabSettingsState | null,
  envValue: string | undefined = process.env.CINDY_ORCA_PEER_COLLAB,
): boolean {
  const envMode = resolveOrcaPeerCollabEnvMode(envValue);
  if (envMode === 'off' || envMode === 'unset') return false;
  if (state && (state.readStatus === 'unreadable' || state.readStatus === 'corrupt')) return false;
  if (state && state.isCustomized) return state.settings.enabled;
  return true;
}

export function buildOrcaPeerCollabSettingsView(
  state: OrcaPeerCollabSettingsState,
  envValue: string | undefined = process.env.CINDY_ORCA_PEER_COLLAB,
): OrcaPeerCollabSettingsView {
  const envMode = resolveOrcaPeerCollabEnvMode(envValue);
  return {
    enabled: state.settings.enabled,
    effectiveEnabled: resolveOrcaPeerCollabEffectiveEnabled(state, envValue),
    envMode,
    isCustomized: state.isCustomized,
    defaults: { enabled: DEFAULT_ORCA_PEER_COLLAB_SETTINGS.enabled },
  };
}

export function readOrcaPeerCollabSettingsStateAtPath(filePath: string): OrcaPeerCollabSettingsState {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return {
        settings: { ...DEFAULT_ORCA_PEER_COLLAB_SETTINGS },
        isCustomized: false,
        disableEpoch: 0,
        readStatus: 'missing',
      };
    }
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw createCorruptSettingsError('Orca peer collaboration settings JSON is corrupt');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw createCorruptSettingsError('Orca peer collaboration settings must be a JSON object');
  }
  const obj = parsed as Record<string, unknown>;
  if ('enabled' in obj && typeof obj.enabled !== 'boolean') {
    throw createCorruptSettingsError('Orca peer collaboration settings enabled field must be boolean');
  }
  if (
    'disableEpoch' in obj
    && (typeof obj.disableEpoch !== 'number' || !Number.isInteger(obj.disableEpoch) || obj.disableEpoch < 0)
  ) {
    throw createCorruptSettingsError('Orca peer collaboration settings disableEpoch field must be a non-negative integer');
  }
  const isCustomized = typeof obj.enabled === 'boolean';
  return {
    settings: normalizeOrcaPeerCollabSettings(obj),
    isCustomized,
    disableEpoch: normalizeDisableEpoch(obj.disableEpoch),
    readStatus: 'ok',
  };
}

export function readOrcaPeerCollabSettingsStateSafeAtPath(filePath: string): OrcaPeerCollabSettingsState {
  try {
    return readOrcaPeerCollabSettingsStateAtPath(filePath);
  } catch (error) {
    const readStatus: OrcaPeerCollabSettingsReadStatus =
      (error as NodeJS.ErrnoException | null)?.code === 'ORCA_SETTINGS_CORRUPT'
        ? 'corrupt'
        : 'unreadable';
    return {
      settings: { ...DEFAULT_ORCA_PEER_COLLAB_SETTINGS },
      isCustomized: false,
      disableEpoch: 0,
      readStatus,
    };
  }
}

let atomicTmpSeq = 0;

export function writeOrcaPeerCollabSettingsAtPath(
  filePath: string,
  settings: OrcaPeerCollabSettings,
  disableEpoch = 0,
): OrcaPeerCollabSettingsState {
  const normalized = normalizeOrcaPeerCollabSettings(settings);
  const safeDisableEpoch = normalizeDisableEpoch(disableEpoch);
  const payload = safeDisableEpoch > 0
    ? { enabled: normalized.enabled, disableEpoch: safeDisableEpoch }
    : { enabled: normalized.enabled };
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  atomicTmpSeq += 1;
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${atomicTmpSeq}.tmp`;
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    fs.renameSync(tmpPath, filePath);
  } catch (error) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
    }
    throw error;
  }
  return { settings: normalized, isCustomized: true, disableEpoch: safeDisableEpoch, readStatus: 'ok' };
}

export interface OrcaPeerCollabSettingsService {
  readState(): OrcaPeerCollabSettingsState;
  getView(): OrcaPeerCollabSettingsView;
  isEffectiveEnabled(): boolean;
  getDisableEpoch(): number;
  getDisableEpochState(): OrcaPeerCollabDisableEpochState;
  setEnabled(enabled: boolean): OrcaPeerCollabSettingsView;
  runSerializedToggle<T>(task: () => Promise<T>): Promise<T>;
  onChange(listener: (view: OrcaPeerCollabSettingsView, previousEffective: boolean) => void): () => void;
}

export function createOrcaPeerCollabSettingsService(options: {
  getFilePath: () => string;
  getEnvValue?: () => string | undefined;
}): OrcaPeerCollabSettingsService {
  const listeners = new Set<(view: OrcaPeerCollabSettingsView, previousEffective: boolean) => void>();
  let toggleChain: Promise<unknown> = Promise.resolve();
  const envValue = () => (options.getEnvValue ? options.getEnvValue() : process.env.CINDY_ORCA_PEER_COLLAB);
  const readState = () => readOrcaPeerCollabSettingsStateAtPath(options.getFilePath());
  const readStateSafe = () => readOrcaPeerCollabSettingsStateSafeAtPath(options.getFilePath());
  const getView = () => {
    const rawEnv = envValue();
    return buildOrcaPeerCollabSettingsView(readStateSafe(), rawEnv);
  };
  const isEffectiveEnabled = () => {
    const rawEnv = envValue();
    if (resolveOrcaPeerCollabEnvMode(rawEnv) !== 'on') return false;
    return resolveOrcaPeerCollabEffectiveEnabled(readStateSafe(), rawEnv);
  };
  const getDisableEpoch = () => {
    const rawEnv = envValue();
    if (resolveOrcaPeerCollabEnvMode(rawEnv) !== 'on') return 0;
    try {
      return readState().disableEpoch;
    } catch {
      return 0;
    }
  };
  const getDisableEpochState = (): OrcaPeerCollabDisableEpochState => {
    const rawEnv = envValue();
    const envMode = resolveOrcaPeerCollabEnvMode(rawEnv);
    if (envMode !== 'on') {
      return {
        ok: true,
        readStatus: 'missing',
        envMode,
        effectiveEnabled: false,
        userDisabled: false,
        disableEpoch: 0,
      };
    }
    const state = readStateSafe();
    const readStatus: OrcaPeerCollabSettingsReadStatus = state.readStatus ?? 'ok';
    const ok = readStatus === 'ok' || readStatus === 'missing';
    const effectiveEnabled = ok && resolveOrcaPeerCollabEffectiveEnabled(state, rawEnv);
    return {
      ok,
      readStatus,
      envMode,
      effectiveEnabled,
      userDisabled: ok && state.isCustomized && state.settings.enabled === false,
      disableEpoch: ok ? state.disableEpoch : 0,
    };
  };
  return {
    readState,
    getView,
    isEffectiveEnabled,
    getDisableEpoch,
    getDisableEpochState,
    setEnabled(enabled: boolean) {
      const rawEnv = envValue();
      const previousState = readStateSafe();
      const previousEffective = resolveOrcaPeerCollabEffectiveEnabled(previousState, rawEnv);
      const shouldBumpDisableEpoch =
        enabled === false
        && (
          previousEffective
          || !previousState.isCustomized
          || previousState.settings.enabled !== false
          || previousState.readStatus === 'corrupt'
          || previousState.readStatus === 'unreadable'
        );
      const nextDisableEpoch = shouldBumpDisableEpoch
        ? previousState.disableEpoch + 1
        : previousState.disableEpoch;
      const nextState = writeOrcaPeerCollabSettingsAtPath(
        options.getFilePath(),
        { enabled },
        nextDisableEpoch,
      );
      const nextView = buildOrcaPeerCollabSettingsView(nextState, rawEnv);
      for (const listener of listeners) {
        try {
          listener(nextView, previousEffective);
        } catch {
        }
      }
      return nextView;
    },
    runSerializedToggle<T>(task: () => Promise<T>): Promise<T> {
      const run = toggleChain.catch(() => undefined).then(() => task());
      toggleChain = run.catch(() => undefined);
      return run;
    },
    onChange(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

const cachedServicesByDir = new Map<string, OrcaPeerCollabSettingsService>();

export function getCachedOrcaPeerCollabSettingsService(profileDir: string): OrcaPeerCollabSettingsService {
  const key = path.resolve(profileDir);
  let service = cachedServicesByDir.get(key);
  if (!service) {
    service = createOrcaPeerCollabSettingsService({
      getFilePath: () => path.join(key, ORCA_PEER_COLLAB_SETTINGS_FILENAME),
    });
    cachedServicesByDir.set(key, service);
  }
  return service;
}
