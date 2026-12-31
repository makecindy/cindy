import { PiLocalSignInRequiredError, type AgentDeps, type AuthAdapter } from '@cindy/maker-core';
import type { Catalog } from '@cindy/model-providers';
import { PI_GOOGLE_AI_ULTRA_NAME, PI_GOOGLE_AI_ULTRA_PROVIDER } from '../../shared/piGoogleAiUltra.js';
import { buildPiGoogleAiUltraProvider, withPiGoogleAiUltra, type PiBundledGoogleAiUltraModel } from './pi-google-ai-ultra-catalog.js';
import { getCachedPiGoogleAiUltraModels, readPiGoogleAiUltraModels } from './piNativeProvidersCore.js';

type ProvidersContext = Parameters<NonNullable<AgentDeps['resolvePiNativeProviders']>>[0];
type ProvidersResult = NonNullable<Awaited<ReturnType<NonNullable<AgentDeps['resolvePiNativeProviders']>>>>;
type NativeAuth = Parameters<typeof buildPiGoogleAiUltraProvider>[0];

export interface PiGoogleAiUltraModelsPorts {
  piBinaryPath(): string | null | undefined;
  authFile(): string | undefined;
  activeCatalog(): Catalog;
  modelsChanged(): void;
  log: { warn(event: string, fields: Record<string, unknown>): void };
}

function catalogSignature(catalog: Catalog, models?: readonly PiBundledGoogleAiUltraModel[]): string {
  const provider = withPiGoogleAiUltra(catalog, models).providers.find(
    (item) => item.id === PI_GOOGLE_AI_ULTRA_PROVIDER,
  );
  return JSON.stringify(
    (provider?.models.pi ?? []).map((model) => [
      model.id,
      model.name,
      model.efforts ?? null,
      model.defaultEffort ?? null,
      model.contextWindow,
      model.maxOutput ?? null,
      model.reasoning ?? false,
      model.status ?? null,
      model.disabled ?? false,
    ]),
  );
}

export function createPiGoogleAiUltraModels(ports: PiGoogleAiUltraModelsPorts) {
  let warmedBinary: string | null = null;
  let warmedModels: readonly PiBundledGoogleAiUltraModel[] | undefined;

  function project(catalog: Catalog): Catalog {
    return withPiGoogleAiUltra(catalog, getCachedPiGoogleAiUltraModels(ports.piBinaryPath()));
  }

  async function refresh(): Promise<boolean> {
    const binary = ports.piBinaryPath();
    if (!binary) return false;
    const models = await readPiGoogleAiUltraModels(binary);
    if (!models?.length || ports.piBinaryPath() !== binary) return false;
    const catalog = ports.activeCatalog();
    const before = catalogSignature(catalog, warmedModels);
    const after = catalogSignature(catalog, models);
    warmedBinary = binary;
    warmedModels = models;
    return after !== before;
  }

  function warm(): void {
    const binary = ports.piBinaryPath();
    if (!binary || !ports.authFile() || warmedBinary === binary) return;
    warmedBinary = binary;
    void readPiGoogleAiUltraModels(binary)
      .then((models) => {
        if (warmedBinary !== binary || ports.piBinaryPath() !== binary) return;
        if (!models?.length) {
          warmedBinary = null;
          return;
        }
        const catalog = ports.activeCatalog();
        const baseline = catalogSignature(catalog, warmedModels);
        const after = catalogSignature(catalog, models);
        warmedModels = models;
        if (after !== baseline) ports.modelsChanged();
      })
      .catch((err) => {
        ports.log.warn('warmPiGoogleAiUltraCatalog failed', { error: err });
        if (warmedBinary === binary) warmedBinary = null;
      });
  }

  return { project, refresh, warm };
}

export function withPiGoogleAiUltraAuth(adapter: AuthAdapter, authFile: () => string | undefined): AuthAdapter {
  return {
    getState: options => options?.providerId === PI_GOOGLE_AI_ULTRA_PROVIDER
      ? Promise.resolve(authFile()
        ? { authenticated: true, authSource: 'oauth', identity: PI_GOOGLE_AI_ULTRA_NAME }
        : { authenticated: false, errorReason: 'pi_google_ai_ultra_sign_in_required' })
      : adapter.getState(options),
    getAuthEnv: options => options?.providerId === PI_GOOGLE_AI_ULTRA_PROVIDER
      ? Promise.resolve({}) : adapter.getAuthEnv(options),
    triggerLogin: options => adapter.triggerLogin(options),
    logout: () => adapter.logout(),
  };
}

export function withPiGoogleAiUltraProviders<Result>(resolve: (ctx: ProvidersContext) => Promise<Result>, ports: {
  resolveAuth(): NativeAuth | undefined;
  piBinaryPath(): string | null | undefined;
  activeCatalog(): Catalog;
}): (ctx: ProvidersContext) => Promise<Result | ProvidersResult> {
  return async (ctx) => {
    if (ctx.providerId !== PI_GOOGLE_AI_ULTRA_PROVIDER) return resolve(ctx);
    if (ctx.remoteHostId) {
      if (ctx.purpose === undefined || ctx.purpose === 'startup') throw new PiLocalSignInRequiredError();
      return { providers: [], env: {} };
    }
    const auth = ports.resolveAuth();
    const piBinaryPath = ctx.runtimeBinaryPath ?? ports.piBinaryPath();
    const bundledModels = auth && piBinaryPath
      ? await readPiGoogleAiUltraModels(piBinaryPath, { cachedOnly: ctx.purpose === 'preview' })
      : undefined;
    return {
      providers: auth ? [buildPiGoogleAiUltraProvider(auth, bundledModels, ports.activeCatalog())] : [],
      env: {},
    };
  };
}
