import { promises as fs } from 'node:fs';
import { prepareCodexDesktopInputRules } from './codexDesktopInputRules.js';
import type { AgentDeps } from '@cindy/maker-core';
import type { ProviderView, Catalog } from '@cindy/model-providers';
import type { createCodexProxyHost } from './codex-proxy-host.js';
import { desktopMakerLogger } from './logger-adapter.js';
import { buildCodexProxySpawnArgs, CODEX_CINDY_COMPACT_PROVIDER_ID, CODEX_GATEWAY_PROVIDER_ID, CODEX_SUMMARY_COMPACT_PROVIDER_ID, CODEX_OPENAI_COMPACT_PROVIDER_ID } from './codex-gateway-config.js';
import { buildCodexCustomProviderArgs, deriveCodexCustomProviderRoutes, registerCodexScopedCustomProviderRoutes, toCodexCustomProviderHostRoutes } from './codex-custom-provider-route.js';
import { buildCodexSubagentSpawnArgs, codexHostUsesSmartSubagentRouting, resolveCodexSubagentRoutingProfile, type CodexSmartSubagentConfig } from './codex-subagent-config.js';
import { restrictCodexRoutesToGuestProvider } from './guest-provider-route-store.js';
import { prepareCodexSmartSubagentConfig, codexSmartSubagentRoutingSignature, selectCodexSmartSubagentCandidates } from './codex-smart-subagent-routing.js';
import { readSubagentModelSettings } from './subagent-model-settings-store.js';
import { prepareCodexBrowserCompanion, resolveCodexBrowserCompanionSpawnConfig } from './codex-browser-companion.js';
import { getActiveCatalog, getActiveCatalogRevision } from './active-catalog.js';
import {
  prepareCodexCustomContextCatalog,
  prepareCodexGuestModelCatalog,
  prepareCodexNativeIsolationCatalog,
  readBundledCodexNativeCatalog,
} from './codex-custom-context-catalog.js';
import {
  buildOfficialCodexConfigOverrideArgs,
  canUseTemporaryCodexHome,
  inspectCodexConfigExternalOverrides,
  prepareSanitizedCodexProbeHome,
  reportCodexExternalConfigOverrideOnce,
  type SanitizedCodexProbeHome,
} from './codexConfigIsolationCore.js';
import { needsOpenAiApiCodexFastDeclaration, needsOpenAiApiCodexUltrafastDeclaration } from './codex-api-model-capabilities.js';
import { readModelContextLimit, resolveModelCompactionPct } from './model-context-limit-store.js';
import { resolveModelDefaultContextWindow } from './catalog-to-descriptors.js';

type Prepare = NonNullable<AgentDeps['prepareCodexExtraSpawnConfig']>;
type Proxy = ReturnType<typeof createCodexProxyHost>;

export function createCodexSpawnConfig(ports: {
  binaryPath: string;
  getCodexHome(): string;
  getCodexExtraSpawnConfig: typeof import('../mcp-integrations/codexEnvironment.desktop.js').getCodexExtraSpawnConfig;
  broadcastCodexRuntimeRoute(): Promise<void>;
  readClaudeApiKey(): string | null;
  isReplacedCindyGatewayKey(value: string): boolean;
  hasCodexOAuthLogin(): Promise<boolean>;
  listProviders(): Promise<ProviderView[]>;
  getDesktopSelectableCatalog(): Catalog;
  resolveDesktopModelContextProviderId: typeof import('./model-context-settings.js').resolveDesktopModelContextProviderId;
  prepareRemote: Prepare;
  readSubagentOAuth: Parameters<Proxy['setCodexSubagentOAuthReader']>[0];
  proxy: Pick<Proxy, 'setCodexProxyAuthInjection' | 'setCodexProxyGatewayKeyReader' | 'setCodexSubagentOAuthReader' | 'ensureCodexCustomContextProxyReady' | 'isCodexCustomContextProxyHandleReady' | 'releaseCodexCustomContextProxy' | 'ensureCodexControlPlaneProxyReady' | 'ensureCodexProxyReady' | 'isCodexControlPlaneProxyHandleReady' | 'isCodexProxyHandleReady' | 'getCodexCustomContextProxyEndpoint' | 'getCodexControlPlaneProxyEndpoint' | 'getCodexProxyEndpoint' | 'setCodexAppliedCustomProviderRoutes'>;
}): Prepare {
  const { getCodexHome, getCodexExtraSpawnConfig, broadcastCodexRuntimeRoute, readClaudeApiKey, isReplacedCindyGatewayKey, getDesktopSelectableCatalog, resolveDesktopModelContextProviderId } = ports;
  const { setCodexProxyAuthInjection, setCodexProxyGatewayKeyReader, setCodexSubagentOAuthReader, ensureCodexCustomContextProxyReady, isCodexCustomContextProxyHandleReady, releaseCodexCustomContextProxy, ensureCodexControlPlaneProxyReady, ensureCodexProxyReady, isCodexControlPlaneProxyHandleReady, isCodexProxyHandleReady, getCodexCustomContextProxyEndpoint, getCodexControlPlaneProxyEndpoint, getCodexProxyEndpoint, setCodexAppliedCustomProviderRoutes } = ports.proxy;
  let lastBrowserCompanionUnavailableKey: string | null = null;
  return async (providers, ctx) => {
        if (ctx.remoteHostId) return ports.prepareRemote(providers, ctx);
        const isControlPlane = ctx.hostPurpose === 'control-plane';
        const isReview = ctx.hostPurpose === 'review';
        const isCustomContext = ctx.hostPurpose === 'custom-context';
        const needsContextScope = isCustomContext || ctx.localAuthPolicy === 'isolated';
        const customContextHostKey = needsContextScope
          ? (ctx.hostScopeKey ?? ctx.customContextHostKey)?.trim() ?? ''
          : '';
        if (needsContextScope && !customContextHostKey) {
          const error = new Error('custom-context Codex host is missing its runtime scope key');
          (error as { codexSpawnConfigFatal?: boolean }).codexSpawnConfigFatal = true;
          throw error;
        }
        const accountProxyKey = ctx.accountHostKey;
        const usesScopedProxy = needsContextScope || !!accountProxyKey;
        const scopedProxyKey = accountProxyKey || customContextHostKey;
        const usesIsolatedProxy = isControlPlane || isReview || usesScopedProxy;
        const guestProviderId = ctx.deviceHostedGuestProviderId?.trim() || undefined;
        const guestSessionId = ctx.deviceHostedGuestSessionId?.trim() || undefined;
        if (ctx.deviceHostedGuestProviderId !== undefined && (!guestProviderId || !guestSessionId || !usesScopedProxy)) {
          const error = new Error('shared-provider Codex host requires its own session-bound scoped proxy');
          (error as { codexSpawnConfigFatal?: boolean }).codexSpawnConfigFatal = true;
          throw error;
        }
        const appHome = getCodexHome();
        const effectiveCodexHome = ctx.codexHome ?? appHome;
        if (!isControlPlane && !ctx.nativeStorageOnly && !guestProviderId) {
          try {
            await prepareCodexDesktopInputRules(ctx.runtimeCodexHome ?? effectiveCodexHome, appHome);
          } catch (cause) {
            throw Object.assign(new Error('Could not prepare Codex desktop input rules', { cause }), { codexSpawnConfigFatal: true });
          }
        }
        let mcpExtraArgs: string[] = [];
        let mcpExtraEnv: Record<string, string> = {};
        let buildSessionMcpConfig: Awaited<ReturnType<Prepare>>['buildSessionMcpConfig'];
        let closeHostMcpInstances: (() => void) | undefined;
        const [mcpSettled, browserSettled, credentialSettled] = await Promise.allSettled([
          !isControlPlane && !isReview && !ctx.nativeStorageOnly && !guestProviderId
            ? getCodexExtraSpawnConfig({
                mcpProviders: providers,
                logger: desktopMakerLogger,
              }).then(
                (cfg) => ({ ok: true as const, cfg }),
                (err: unknown) => ({ ok: false as const, err }),
              )
            : Promise.resolve(null),
          isControlPlane || isReview || guestProviderId
            ? Promise.resolve(null)
            : prepareCodexBrowserCompanion({ codexHome: ctx.runtimeCodexHome ?? effectiveCodexHome }),
          ctx.credentialMode !== undefined
            ? Promise.resolve(ctx.credentialMode)
            : ports.hasCodexOAuthLogin().then((loggedIn) => (loggedIn ? 'oauth-bearer' as const : 'gateway-key' as const)),
        ]);
        const mcpOutcome = mcpSettled.status === 'fulfilled' ? mcpSettled.value : null;
        if (mcpOutcome) {
          if (mcpOutcome.ok) {
            const cfg = mcpOutcome.cfg;
            mcpExtraArgs = [...cfg.extraArgs];
            mcpExtraEnv = cfg.extraEnv;
            const { bridge, buildSessionMcpConfig: build } = cfg;
            if (bridge && build) {
              const instances = new Set<string>();
              buildSessionMcpConfig = (id, session) => {
                instances.add(id);
                return build(id, session);
              };
              closeHostMcpInstances = () => {
                for (const id of instances) bridge.closeSessionInstance(id);
                instances.clear();
              };
            } else {
              buildSessionMcpConfig = build;
            }
          } else {
            desktopMakerLogger.error('codex MCP bridge prep failed, continuing without lizi MCP', {
              message: mcpOutcome.err instanceof Error ? mcpOutcome.err.message : String(mcpOutcome.err),
            });
          }
        }
        if (browserSettled.status === 'rejected') throw browserSettled.reason;
        const browserCompanion = browserSettled.value;
        const browserCompanionSpawnConfig =
          resolveCodexBrowserCompanionSpawnConfig(browserCompanion);
        mcpExtraArgs.push(...browserCompanionSpawnConfig.extraArgs);
        if (browserCompanion?.status === 'ready') {
          lastBrowserCompanionUnavailableKey = null;
        } else if (
          browserCompanion?.status === 'unavailable' &&
          browserCompanion.reason !== 'platform_unsupported'
        ) {
          const unavailableKey = `${browserCompanion.reason}\u0000${browserCompanion.detail}`;
          const changed = unavailableKey !== lastBrowserCompanionUnavailableKey;
          lastBrowserCompanionUnavailableKey = unavailableKey;
          if (browserCompanion.reason === 'provider_not_installed') {
            if (changed) {
              desktopMakerLogger.debug?.('Codex Browser companion not installed', {
                reason: browserCompanion.reason,
                detail: browserCompanion.detail,
              });
            }
          } else if (changed) {
            desktopMakerLogger.warn('Codex Browser companion unavailable', {
              reason: browserCompanion.reason,
              detail: browserCompanion.detail,
            });
          } else {
            desktopMakerLogger.debug?.('Codex Browser companion unavailable (unchanged)', {
              reason: browserCompanion.reason,
              detail: browserCompanion.detail,
            });
          }
        }
        if (credentialSettled.status === 'rejected') throw credentialSettled.reason;
        const credentialMode = credentialSettled.value;
        const authInjection =
          credentialMode === 'oauth-bearer'
            ? 'oauth-bearer'
            : credentialMode === 'provider-oauth'
              ? 'provider-oauth'
              : 'env-key';
        const useOAuthBearer = authInjection === 'oauth-bearer';
        if (!usesIsolatedProxy) {
          setCodexProxyAuthInjection(authInjection);
          await broadcastCodexRuntimeRoute();
        }
        setCodexProxyGatewayKeyReader(readClaudeApiKey, isReplacedCindyGatewayKey);
        setCodexSubagentOAuthReader(ports.readSubagentOAuth);

        const customContextProviderRoutes = usesScopedProxy
          ? restrictCodexRoutesToGuestProvider(deriveCodexCustomProviderRoutes(getActiveCatalog()), guestProviderId)
          : [];

        if (usesScopedProxy) {
          await ensureCodexCustomContextProxyReady(
            scopedProxyKey,
            authInjection,
            customContextProviderRoutes,
            guestProviderId,
            guestSessionId,
          );
          if (guestProviderId && !isCodexCustomContextProxyHandleReady(scopedProxyKey)) {
            await releaseCodexCustomContextProxy(scopedProxyKey);
            const error = new Error('shared-provider Codex host requires the local proxy, but the proxy is not ready');
            (error as { codexSpawnConfigFatal?: boolean }).codexSpawnConfigFatal = true;
            throw error;
          }
        } else if (usesIsolatedProxy) {
          await ensureCodexControlPlaneProxyReady(authInjection);
        } else {
          await ensureCodexProxyReady();
        }
        const ready = usesScopedProxy
          ? isCodexCustomContextProxyHandleReady(scopedProxyKey)
          : usesIsolatedProxy
            ? isCodexControlPlaneProxyHandleReady(authInjection)
            : isCodexProxyHandleReady();
        if (!ready) {
          const error = new Error(
            authInjection === 'provider-oauth'
              ? 'Codex provider OAuth mode requires the local proxy, but the proxy is not ready'
              : useOAuthBearer
                ? 'Codex OAuth mode requires the local proxy, but the proxy is not ready'
                : 'Codex gateway mode requires the local proxy, but the proxy is not ready',
          );
          (error as { codexSpawnConfigFatal?: boolean }).codexSpawnConfigFatal = true;
          if (usesScopedProxy) {
            await releaseCodexCustomContextProxy(scopedProxyKey);
          }
          throw error;
        }
        const endpoint = usesScopedProxy
          ? getCodexCustomContextProxyEndpoint(scopedProxyKey)
          : usesIsolatedProxy
            ? getCodexControlPlaneProxyEndpoint(authInjection)
            : getCodexProxyEndpoint();
        const codexCustomProviderRoutes =
          usesScopedProxy && ready
            ? customContextProviderRoutes
            : !usesIsolatedProxy && ready
              ? deriveCodexCustomProviderRoutes(getActiveCatalog())
              : [];
        if (!usesIsolatedProxy) {
          setCodexAppliedCustomProviderRoutes(codexCustomProviderRoutes);
        }
        const codexCustomProviderSpawn = buildCodexCustomProviderArgs(
          endpoint,
          authInjection,
          codexCustomProviderRoutes,
        );
        const externalConfigOverrides = useOAuthBearer
          ? await inspectCodexConfigExternalOverrides(effectiveCodexHome)
          : undefined;
        if (externalConfigOverrides) {
          reportCodexExternalConfigOverrideOnce(
            isControlPlane ? 'codex-control-plane-spawn' : 'codex-task-spawn',
            effectiveCodexHome,
            externalConfigOverrides,
            (message, fields) => desktopMakerLogger.warn(message, fields),
          );
        }
        const storedSubagentModelSettings = readSubagentModelSettings();
        let smartSubagentConfig: CodexSmartSubagentConfig | undefined;
        if (ready && codexHostUsesSmartSubagentRouting(storedSubagentModelSettings, ctx)) {
          try {
            const providerViews: ProviderView[] =
              await ports.listProviders();
            smartSubagentConfig = prepareCodexSmartSubagentConfig({
              codexHome: effectiveCodexHome,
              ...(ctx.runtimeCodexHome ? { outputCodexHome: ctx.runtimeCodexHome } : {}),
              ...(externalConfigOverrides?.hasExternalOverride
                ? { baseCatalog: await readBundledCodexNativeCatalog(ports.binaryPath) }
                : {}),
              providerViews,
              allowChatGptOAuth: true,
              oauthProviderId: ctx.providerId,
              catalogRevision: getActiveCatalogRevision(),
            }) ?? undefined;
          } catch {
            desktopMakerLogger.warn(
              'Codex smart Subagent catalog unavailable; preserving native routing',
              { code: 'CODEX_SMART_CATALOG_UNAVAILABLE' },
            );
          }
        }
        let contextProviderModels: string[] | undefined;
        let customContextCatalogArgs: string[] = [];
        let customContextCatalogPath: string | undefined;
        const guestModelIds = ctx.deviceHostedGuestModelIds ?? [];
        const requestedCatalogModel = ctx.customContextModel?.trim();
        if (isCustomContext || (isReview && requestedCatalogModel)) {
          const contextWindow = ctx.customContextWindow;
          try {
            if (!requestedCatalogModel || (isCustomContext &&
                (typeof contextWindow !== 'number' || !Number.isFinite(contextWindow) || contextWindow <= 0))) {
              throw new Error('custom-context Codex host is missing its model or context window');
            }
            const catalog = getDesktopSelectableCatalog();
            const source = resolveDesktopModelContextProviderId(catalog, 'codex', ctx.customContextProviderId, requestedCatalogModel);
            const provider = catalog.providers.find(provider => provider.id === source);
            const canDeclareTiers = !guestProviderId || (source === guestProviderId && guestModelIds.includes(requestedCatalogModel));
            const declareFastMode = canDeclareTiers && needsOpenAiApiCodexFastDeclaration(provider, requestedCatalogModel);
            const declareUltrafastMode = declareFastMode && needsOpenAiApiCodexUltrafastDeclaration(provider, requestedCatalogModel);
            if (isCustomContext) contextProviderModels = provider?.models.codex?.map(model => model.id) ?? [];
            if (isCustomContext || declareFastMode) {
              const budgets = isCustomContext ? {
                contextWindow,
                modelIds: contextProviderModels,
                resolveCompactionPct: (id: string) => resolveModelCompactionPct(getDesktopSelectableCatalog(), 'codex', source, id),
                resolveContextWindow: (nativeModelId: string) => {
                  return (source ? readModelContextLimit('codex', source, nativeModelId) : null)
                    ?? resolveModelDefaultContextWindow(catalog, 'codex', source, nativeModelId);
                },
              } : {};
              const customCatalog = await prepareCodexCustomContextCatalog({
                binaryPath: ports.binaryPath,
                codexHome: effectiveCodexHome,
                ...(ctx.runtimeCodexHome ? { outputCodexHome: ctx.runtimeCodexHome } : {}),
                modelId: requestedCatalogModel,
                declareFastMode,
                declareUltrafastMode,
                ...(guestProviderId ? { allowFallbackApplyPatch: false } : {}),
                ...(useOAuthBearer ? { ignoreExternalConfigCatalog: true } : {}),
                ...budgets,
                ...(smartSubagentConfig
                  ? { baseCatalog: smartSubagentConfig.modelCatalog }
                  : {}),
              });
              customContextCatalogPath = customCatalog.catalogPath;
              if (smartSubagentConfig) {
                smartSubagentConfig = { ...smartSubagentConfig, catalogPath: customCatalog.catalogPath };
              } else {
                customContextCatalogArgs = customCatalog.extraArgs;
              }
            }
          } catch (error) {
            if (usesScopedProxy) await releaseCodexCustomContextProxy(scopedProxyKey);
            const fatal = error instanceof Error ? error : new Error(String(error));
            (fatal as { codexSpawnConfigFatal?: boolean }).codexSpawnConfigFatal = true;
            throw fatal;
          }
        }
        if (guestProviderId) {
          try {
            contextProviderModels = contextProviderModels?.filter(model => guestModelIds.includes(model));
            const guestCatalog = await prepareCodexGuestModelCatalog({
              binaryPath: ports.binaryPath, codexHome: effectiveCodexHome,
              ...(ctx.runtimeCodexHome ? { outputCodexHome: ctx.runtimeCodexHome } : {}),
              modelIds: guestModelIds,
              ...(useOAuthBearer ? { ignoreExternalConfigCatalog: true } : {}),
              ...(customContextCatalogPath ? { baseCatalog: JSON.parse(await fs.readFile(customContextCatalogPath, 'utf8')) } : {}),
            });
            customContextCatalogArgs = guestCatalog.extraArgs;
          } catch (error) {
            await releaseCodexCustomContextProxy(scopedProxyKey);
            const fatal = error instanceof Error ? error : new Error(String(error));
            (fatal as { codexSpawnConfigFatal?: boolean }).codexSpawnConfigFatal = true;
            throw fatal;
          }
        }
        let isolatedControlPlaneProbe: SanitizedCodexProbeHome | undefined;
        let officialConfigOverrideArgs: string[] = [];
        if (externalConfigOverrides?.hasExternalOverride) {
          officialConfigOverrideArgs = buildOfficialCodexConfigOverrideArgs(
            externalConfigOverrides,
            { includeModelProvider: false },
          );
          try {
            if (isControlPlane && ctx.modelDiscoveryOnly && canUseTemporaryCodexHome(externalConfigOverrides)) {
              isolatedControlPlaneProbe = await prepareSanitizedCodexProbeHome(effectiveCodexHome, {
                overrides: externalConfigOverrides,
              });
            } else if (customContextCatalogArgs.length === 0 && !smartSubagentConfig) {
              const isolatedCatalog = await prepareCodexNativeIsolationCatalog({
                binaryPath: ports.binaryPath,
                codexHome: effectiveCodexHome,
                ...(ctx.runtimeCodexHome ? { outputCodexHome: ctx.runtimeCodexHome } : {}),
              });
              customContextCatalogArgs = isolatedCatalog.extraArgs;
            }
          } catch (cause) {
            if (usesScopedProxy) await releaseCodexCustomContextProxy(scopedProxyKey);
            throw Object.assign(new Error('Could not isolate the built-in Codex configuration', { cause }), {
              codexSpawnConfigFatal: true,
            });
          }
        }
        const codexSubagentRoutingProfile = resolveCodexSubagentRoutingProfile(
          storedSubagentModelSettings,
          smartSubagentConfig,
        );
        const releaseScopedCapabilities = usesScopedProxy
          ? registerCodexScopedCustomProviderRoutes(scopedProxyKey, codexCustomProviderRoutes)
          : undefined;
        return {
          extraArgs: [
            ...mcpExtraArgs,
            ...(!isReview && !ctx.remoteHostId
              ? buildCodexSubagentSpawnArgs(storedSubagentModelSettings, smartSubagentConfig)
              : []),
            ...customContextCatalogArgs,
            ...officialConfigOverrideArgs,
            ...buildCodexProxySpawnArgs(endpoint, authInjection),
            ...codexCustomProviderSpawn.extraArgs,
          ],
          extraEnv: {
            ...mcpExtraEnv,
            ...codexCustomProviderSpawn.extraEnv,
            ...(isolatedControlPlaneProbe ? { CODEX_HOME: isolatedControlPlaneProbe.codexHome } : {}),
          },
          ...(smartSubagentConfig
            ? { smartSubagentRoutes: smartSubagentConfig.routes }
            : {}),
          ...(buildSessionMcpConfig ? { buildSessionMcpConfig } : {}),
          contextProviderModels,
          codexProxyActive: ready,
          codexDefaultModelProviderId: CODEX_GATEWAY_PROVIDER_ID,
          codexOpenAiWebSocketsEnabled: useOAuthBearer && ready,
          codexSubagentRoutingProfile,
          ...(smartSubagentConfig
            ? { codexSubagentRoutingSignature: smartSubagentConfig.routingSignature }
            : {}),
          ...(codexCustomProviderRoutes.length > 0
            ? { codexCustomProviderRoutes: toCodexCustomProviderHostRoutes(codexCustomProviderRoutes) }
            : {}),
          codexBrowserUseAvailable: browserCompanionSpawnConfig.codexBrowserUseAvailable,
          ...(browserCompanion?.status === 'ready'
            ? {
                codexBrowserUseVersion: browserCompanion.version,
                codexBrowserUseStartupTimeoutMs: browserCompanion.startupTimeoutMs,
              }
            : {}),
          ...(ready
            ? { codexCindyRemoteCompactionProviderId: CODEX_CINDY_COMPACT_PROVIDER_ID,
                codexLocalCompactionProviderId: CODEX_SUMMARY_COMPACT_PROVIDER_ID }
            : {}),
          ...(useOAuthBearer && ready
            ? { codexRemoteCompactionProviderId: CODEX_OPENAI_COMPACT_PROVIDER_ID }
            : {}),
          ...(usesScopedProxy || closeHostMcpInstances || isolatedControlPlaneProbe
            ? {
                onHostRetired: async () => {
                  closeHostMcpInstances?.();
                  releaseScopedCapabilities?.();
                  if (usesScopedProxy) await releaseCodexCustomContextProxy(scopedProxyKey);
                  await isolatedControlPlaneProbe?.cleanup();
                },
              }
            : {}),
        };
      };
}

export function createCodexRoutingSignature(listProviders: () => Promise<ProviderView[]>): NonNullable<AgentDeps['resolveCodexSubagentRoutingSignature']> {
  return async (_providers, ctx) => {
    const settings = readSubagentModelSettings();
    if (!codexHostUsesSmartSubagentRouting(settings, ctx)) return 'default';
    const candidates = selectCodexSmartSubagentCandidates(await listProviders(), {
      allowChatGptOAuth: ctx.credentialMode !== undefined, oauthProviderId: ctx.providerId,
    });
    return codexSmartSubagentRoutingSignature(candidates, getActiveCatalogRevision()) ?? 'default';
  };
}
