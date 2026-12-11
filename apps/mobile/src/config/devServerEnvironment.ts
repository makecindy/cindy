import AsyncStorage from '@react-native-async-storage/async-storage';

export type DevServerEnvironment = 'dev' | 'release';

export interface DevServerEndpointStartupStep {
  manifestBaseUrl: string;
  preserveBuildReleaseMetadata: boolean;
}

export interface DevServerEnvironmentReloadSwitch {
  current: DevServerEnvironment;
  next: DevServerEnvironment;
  reload: () => Promise<void> | void;
  setEnvironment: (environment: DevServerEnvironment) => Promise<void>;
}

export type DevServerEndpointStartupRunOutcome =
  | { ok: true }
  | { ok: false; reason: string; canResetToDev: boolean };

export const DEV_SERVER_ENVIRONMENT_SWITCH_ENABLED =
  process.env.EXPO_PUBLIC_CINDY_AUTH_REGION === 'dev';

const STORAGE_KEY = 'cindy.mobile.devServerEnvironment.release.v1';
const DEFAULT_ENVIRONMENT: DevServerEnvironment = 'dev';

let activeEnvironment: DevServerEnvironment = DEFAULT_ENVIRONMENT;
let hydrated = false;
let hydratePromise: Promise<DevServerEnvironment> | null = null;
let mutationTail: Promise<void> = Promise.resolve();
const listeners = new Set<() => void>();

function notifyListeners(): void {
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
    }
  }
}

function restoreActiveEnvironment(environment: DevServerEnvironment): void {
  activeEnvironment = environment;
  hydrated = true;
  notifyListeners();
}

export function hydrateDevServerEnvironment(): Promise<DevServerEnvironment> {
  if (!DEV_SERVER_ENVIRONMENT_SWITCH_ENABLED) {
    hydrated = true;
    activeEnvironment = DEFAULT_ENVIRONMENT;
    return Promise.resolve(activeEnvironment);
  }
  if (hydrated) return Promise.resolve(activeEnvironment);
  if (hydratePromise) return hydratePromise;
  hydratePromise = AsyncStorage.getItem(STORAGE_KEY)
    .then((raw) => {
      activeEnvironment = raw === 'release' ? 'release' : DEFAULT_ENVIRONMENT;
      hydrated = true;
      notifyListeners();
      return activeEnvironment;
    })
    .catch(() => {
      activeEnvironment = DEFAULT_ENVIRONMENT;
      hydrated = true;
      notifyListeners();
      return activeEnvironment;
    })
    .finally(() => {
      hydratePromise = null;
    });
  return hydratePromise;
}

export function getDevServerEnvironment(): DevServerEnvironment {
  return activeEnvironment;
}

export function subscribeDevServerEnvironment(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function buildDevServerEndpointStartupSteps(input: {
  buildManifestBaseUrl: string;
  defaultEndpointGateEnabled: boolean;
  environment: DevServerEnvironment;
  releaseManifestBaseUrl: string;
  switchEnabled: boolean;
}): DevServerEndpointStartupStep[] {
  const steps: DevServerEndpointStartupStep[] = [];
  if (input.defaultEndpointGateEnabled) {
    steps.push({
      manifestBaseUrl: input.buildManifestBaseUrl,
      preserveBuildReleaseMetadata: false,
    });
  }
  if (input.switchEnabled && input.environment === 'release') {
    steps.push({
      manifestBaseUrl: input.releaseManifestBaseUrl,
      preserveBuildReleaseMetadata: true,
    });
  }
  return steps;
}

export async function runDevServerEndpointStartupSteps(
  steps: readonly DevServerEndpointStartupStep[],
  runStep: (
    step: DevServerEndpointStartupStep,
  ) => Promise<{ ok: true } | { ok: false; reason: string }>,
): Promise<DevServerEndpointStartupRunOutcome> {
  for (const step of steps) {
    const outcome = await runStep(step);
    if (!outcome.ok) {
      return {
        ...outcome,
        canResetToDev: step.preserveBuildReleaseMetadata,
      };
    }
  }
  return { ok: true };
}

export async function switchDevServerEnvironmentAndReload(
  input: DevServerEnvironmentReloadSwitch,
): Promise<void> {
  await input.setEnvironment(input.next);
  try {
    await input.reload();
  } catch (error) {
    try {
      await input.setEnvironment(input.current);
    } catch {
      restoreActiveEnvironment(input.current);
    }
    throw error;
  }
}

export async function setDevServerEnvironment(
  next: DevServerEnvironment,
): Promise<void> {
  if (!DEV_SERVER_ENVIRONMENT_SWITCH_ENABLED) {
    throw new Error('dev-server-environment-switch-unavailable');
  }
  await hydrateDevServerEnvironment();
  const run = mutationTail.then(async () => {
    if (next === 'release') await AsyncStorage.setItem(STORAGE_KEY, 'release');
    else await AsyncStorage.removeItem(STORAGE_KEY);
    activeEnvironment = next;
    notifyListeners();
  });
  mutationTail = run.catch(() => undefined);
  return run;
}

export const __testing = {
  storageKey: STORAGE_KEY,
  async resetMemory(): Promise<void> {
    await mutationTail.catch(() => undefined);
    activeEnvironment = DEFAULT_ENVIRONMENT;
    hydrated = false;
    hydratePromise = null;
    mutationTail = Promise.resolve();
    listeners.clear();
  },
};
