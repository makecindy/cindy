import {
  classifyEndpointManifestFailure,
  type ResilientEndpointResult,
  type ClientEndpointMap,
  type ClientEndpointRegion,
} from '@cindy/maker-shared/client-endpoints';

import {
  BUILD_AUTH_REGION,
  ENDPOINT_MANIFEST_BASE_URL,
  applyResolvedClientEndpoints,
} from './env';
import {
  fetchMobileEndpointManifest,
  resolveMobileEndpointManifest,
} from './endpointManifestLoader';

const AUTO_RETRY_DELAYS_MS: readonly number[] = [700, 2000];
export type ManifestFetchResult =
  { ok: true; text: string } | { ok: false; detail: string };
const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

export interface StartupEndpointResolveDeps {
  fetchManifest?: (timeoutMs: number) => Promise<ManifestFetchResult>;
  resolveIsTestFlight?: () => Promise<boolean>;
  apply?: (
    resolved: ClientEndpointMap & {
      reviewVersion: string | null;
      isTestFlight: boolean;
      region: 'cn' | 'global' | null;
    },
  ) => void;
  manifestBaseUrl?: string;
  expectedRegion?: ClientEndpointRegion;
  preserveBuildReleaseMetadata?: boolean;
  timeoutMs?: number;
  autoRetryDelaysMs?: readonly number[];
  sleep?: (ms: number) => Promise<void>;
}

export type StartupEndpointResolveOutcome =
  | {
      ok: true;
      source: 'cdn' | 'mirror' | 'cache' | 'bundled';
    }
  | { ok: false; reason: string };

export async function runStartupEndpointResolve(
  deps: StartupEndpointResolveDeps = {},
): Promise<StartupEndpointResolveOutcome> {
  try {
    const baseUrl = deps.manifestBaseUrl ?? ENDPOINT_MANIFEST_BASE_URL;
    const expectedRegion = deps.expectedRegion ?? BUILD_AUTH_REGION;
    const apply =
      deps.apply ??
      ((resolved) =>
        applyResolvedClientEndpoints(resolved, {
          preserveBuildReleaseMetadata:
            deps.preserveBuildReleaseMetadata === true,
        }));
    let outcome: ResilientEndpointResult;
    for (let attempt = 0; ; attempt += 1) {
      outcome = await resolveMobileEndpointManifest(expectedRegion, baseUrl, {
        timeoutMs: deps.timeoutMs,
        fetchText: (url, timeoutMs) =>
          deps.fetchManifest
            ? deps.fetchManifest(timeoutMs)
            : fetchMobileEndpointManifest(url, timeoutMs),
      });
      if (outcome.ok) break;
      const delay = (deps.autoRetryDelaysMs ?? AUTO_RETRY_DELAYS_MS)[attempt];
      if (
        classifyEndpointManifestFailure(outcome.reason) !== 'network' ||
        delay === undefined
      )
        return outcome;
      await (deps.sleep ?? defaultSleep)(delay);
    }
    const result = outcome.parsed;

    let isTestFlight = false;
    try {
      isTestFlight = await (deps.resolveIsTestFlight?.() ??
        Promise.resolve(false));
    } catch {
      isTestFlight = false;
    }

    apply({
      ...result.endpoints,
      reviewVersion: result.reviewVersion,
      isTestFlight,
      region: result.region,
    });
    return {
      ok: true,
      source: outcome.source === 'network' ? 'cdn' : outcome.source,
    };
  } catch {
    return { ok: false, reason: 'internal-error' };
  }
}
