import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import path from 'node:path';

import { createAuxiliaryModelSettings, type AuxiliaryModelSettingsPorts } from '../../../desktop/src/main/maker-ipc/auxiliaryModelSettingsCore.js';
import { shouldSuppressLocalCodexAuth } from '../../../desktop/src/main/maker-host/codex-auth-invalidation.js';
import { isNativeProviderAuthBound } from '../../../desktop/src/main/maker-host/nativeProviderAuthBinding.js';
import { createAuxiliaryModelHealthService } from '../../../desktop/src/main/utility-model/auxiliaryModelHealthServiceCore.js';
import { createAuxiliaryModelRouteHealth } from '../../../desktop/src/main/utility-model/auxiliaryModelRouteHealthCore.js';
import { buildAuxiliaryRouteOptions } from '../../../desktop/src/main/utility-model/auxiliaryRouteRefsCore.js';
import { createOneshotProviderUsability, type OneshotProviderUsabilityPorts } from '../../../desktop/src/main/utility-model/oneshotProviderUsabilityCore.js';
import type { createOneShotCandidates } from '../../../desktop/src/main/utility-model/oneShotCandidatesCore.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { APP_SETTINGS_CHANGED } from '../../../desktop/src/shared/appPreferenceControl.js';
import { AUXILIARY_MODEL_HEALTH_SECTION } from '../../../desktop/src/shared/auxiliaryModelHealth.js';
import { TRANSLATION_RELAY_SETTINGS_SECTION } from '../../../desktop/src/shared/translationRelaySettings.js';
import { createTranslationRelaySettingsStore } from '../../../desktop/src/main/utility-model/translationRelaySettingsStoreCore.js';
import type { DataOwnerPushStamp } from '../../../desktop/src/shared/dataOwnerPush.js';
import { createHostAuxiliaryModelChain } from './auxiliary-model-chain.js';
import { holdError, type ProfileHold } from './profile-hold.js';
import type { createHostProviderConfig } from './provider-config.js';

type OneShot = ReturnType<typeof createOneShotCandidates>;
type Maker = Parameters<OneShot['requestUtilityText']>[0];

const HOLD_CROSSED = 'A Cindy desktop app used this data while the request ran; try again';

export interface HostAuxiliaryModelsOptions {
  userDataDir: string;
  expandRouteRef(routeId: string): string[];
  refreshModelGroups(): Promise<unknown> | undefined;
  getCatalog: AuxiliaryModelSettingsPorts['getCatalog'];
  readModelDisableOverrides: AuxiliaryModelSettingsPorts['readModelDisableOverrides'];
  readProviderOrder(): readonly string[];
  credentials: OneshotProviderUsabilityPorts;
  isCindyAiPaymentRequired(model: string, agentKind?: string): boolean;
  cindyAiProviderName(): string;
  owner: { scopeKey(): string; pushStamp(): DataOwnerPushStamp; boundaryPending(): boolean };
  hold: { reason(): ProfileHold | null; generation(): number };
  agent(): { oneShot: OneShot; maker: Maker } | null;
  publish(channel: string, payload: unknown): void;
  log: { warn(message: string, details: { error: unknown }): void };
}

export function hasHostChatgptOneshotReadiness(profileDir: string, held: boolean): boolean {
  if (!isNativeProviderAuthBound('openai', { repair: !held })) return false;
  const codexHome = path.join(profileDir, 'codex-home');
  const authPath = path.join(codexHome, 'auth.json');
  if (shouldSuppressLocalCodexAuth(codexHome, authPath)) return false;
  try {
    const parsed = JSON.parse(fs.readFileSync(authPath, 'utf-8')) as {
      tokens?: { access_token?: unknown; account_id?: unknown; id_token?: unknown };
    };
    const filled = (value: unknown) => typeof value === 'string' && value.length > 0;
    return filled(parsed.tokens?.access_token) && (filled(parsed.tokens?.account_id) || filled(parsed.tokens?.id_token));
  } catch {
    return false;
  }
}

export function hostOneshotCredentials(options: {
  profileDir: string;
  providerConfig(): ReturnType<typeof createHostProviderConfig> | null;
  hasCindyAiGateway(): boolean;
  isHeld(): boolean;
}): OneshotProviderUsabilityPorts {
  return {
    subscriptionPoolConnected: () => null,
    hasGrokOAuthLogin: id => {
      const grok = options.providerConfig()?.grok;
      if (!grok) return false;
      return options.isHeld() ? grok.hasGrokOAuthLoginReadOnly(id) : grok.hasGrokOAuthLogin(id);
    },
    codexAccountAuthenticated: id => options.providerConfig()?.codexAccounts.codexAccountState(id).authenticated ?? false,
    hasCindyAiGateway: () => options.hasCindyAiGateway(),
    hasChatgptOneshotReadiness: () => hasHostChatgptOneshotReadiness(options.profileDir, options.isHeld()),
    readCachedGenericOAuthAccessToken: (id, oauth) => options.providerConfig()?.oauth.readCachedGenericOAuthAccessToken(id, oauth) ?? null,
    readCustomProviderKey: (id, agent) => options.providerConfig()?.readKey(id, agent) ?? null,
  };
}

export function createHostAuxiliaryModels(options: HostAuxiliaryModelsOptions) {
  const runGate = new AsyncLocalStorage<{ readonly allowed: () => boolean; committed: boolean }>();
  const dispatchAllowed = () => runGate.getStore()?.allowed() ?? true;
  const crossed = () => holdError(options.hold.reason() ?? HOLD_CROSSED);
  const assertWritable = () => {
    const held = options.hold.reason();
    if (held) throw holdError(held);
  };

  let settingsRead: ((models: readonly string[]) => void) | undefined;
  const { settings, chain } = createHostAuxiliaryModelChain({
    userDataDir: options.userDataDir,
    expandRouteRef: routeId => options.expandRouteRef(routeId),
    assertWritable,
    onSettingsRead: models => settingsRead?.(models),
  });
  const translationRelaySettings = createTranslationRelaySettingsStore({ assertWritable });

  const routeHealth = createAuxiliaryModelRouteHealth({
    ownerScopeKey: () => options.owner.scopeKey(),
    ownerPushStamp: () => options.owner.pushStamp(),
    isSessionBoundaryPending: () => options.owner.boundaryPending(),
    getEffectiveChain: models => chain.getEffectiveAuxiliaryModelChain(models),
    onSettingsRead: listener => { settingsRead = listener; },
  });
  routeHealth.setAuxiliaryModelHealthBroadcaster((channel, payload) => options.publish(channel, payload));
  routeHealth.observeAuxiliarySettingsReads();

  const usability = createOneshotProviderUsability(options.credentials);
  const hasCredential: AuxiliaryModelSettingsPorts['hasCredential'] = (provider, agentKind) =>
    usability.hasOneshotProviderCredential(provider, agentKind);

  const service = createAuxiliaryModelHealthService({
    getEffectiveRefs: () => chain.getEffectiveAuxiliaryModelRefs(),
    getCatalog: () => options.getCatalog(),
    readModelDisableOverrides: () => options.readModelDisableOverrides(),
    readProviderOrder: () => options.readProviderOrder(),
    hasCredential,
    isCindyAiPaymentRequired: (model, agentKind) => options.isCindyAiPaymentRequired(model, agentKind),
    cindyAiProviderName: () => options.cindyAiProviderName(),
    notify: () => options.publish(APP_SETTINGS_CHANGED, {
      section: AUXILIARY_MODEL_HEALTH_SECTION, ownerStamp: options.owner.pushStamp(),
    }),
    ownerKey: () => options.owner.scopeKey(),
    log: options.log,
  });

  const agent = () => {
    const current = options.agent();
    if (!current) throwIpcError('PRECONDITION_FAILED', 'Agent runtime is not ready');
    return current;
  };
  const admittedMakers = new WeakMap<Maker, Maker>();
  const admitted = (maker: Maker): Maker => {
    const known = admittedMakers.get(maker);
    if (known) return known;
    const wrapped = new Proxy(maker, {
      get(target, key) {
        if (key === 'oneShot') {
          return (...[kind, prompt, opts]: Parameters<Maker['oneShot']>) => target.oneShot(kind, prompt, {
            ...opts,
            dispatchAdmitted: () => dispatchAllowed() && (opts?.dispatchAdmitted?.() ?? true),
          });
        }
        const value: unknown = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    admittedMakers.set(maker, wrapped);
    return wrapped;
  };
  const core = createAuxiliaryModelSettings({
    ownerScopeKey: () => options.owner.scopeKey(),
    isSessionBoundaryPending: () => options.owner.boundaryPending() || !dispatchAllowed(),
    getCatalog: () => options.getCatalog(),
    cindyAiProviderName: () => options.cindyAiProviderName(),
    readModelDisableOverrides: () => options.readModelDisableOverrides(),
    readProviderOrder: () => options.readProviderOrder(),
    hasCredential,
    isRouteDisabled: (...args) => options.agent()?.oneShot.isUtilityRouteDisabled(...args) ?? true,
    isRoutePaymentRequired: (...args) => options.agent()?.oneShot.isUtilityRoutePaymentRequired(...args) ?? false,
    readSettings: () => settings.readAuxiliaryModelSettings(),
    readSettingsState: () => settings.readAuxiliaryModelSettingsState(),
    writeSettingsPatch: async (...args) => {
      const written = await settings.writeAuxiliaryModelSettingsPatch(...args);
      const run = runGate.getStore();
      if (run && written) run.committed = true;
      return written;
    },
    captureRoutes: (...args) => agent().oneShot.captureAuxiliaryRoutes(...args),
    requestText: (...args) => agent().oneShot.requestUtilityText(...args),
    getMaker: async () => admitted(agent().maker),
    expandRouteRef: routeId => options.expandRouteRef(routeId),
    buildRouteOptions: (...args) => buildAuxiliaryRouteOptions(...args),
    refreshModelGroups: () => (options.hold.reason() ? undefined : options.refreshModelGroups()),
    getEffectiveChain: () => chain.getEffectiveAuxiliaryModelChain(),
    recoverTestedRoutes: refs => routeHealth.recoverTestedAuxiliaryRoutes(refs),
    retainRoutes: (effective, saved) => routeHealth.retainAuxiliaryModelRoutes(effective, saved),
    dismissNotice: (sessionId, noticeId) => routeHealth.dismissAuxiliaryModelNotice(sessionId, noticeId),
    refreshHealth: () => service.refreshAuxiliaryModelHealth(),
    log: options.log,
  });

  async function gated<T>(work: () => Promise<T>): Promise<T> {
    assertWritable();
    const generation = options.hold.generation();
    const owner = options.owner.scopeKey();
    const sameCycle = () => options.hold.reason() === null && options.hold.generation() === generation;
    const allowed = () => sameCycle() && !options.owner.boundaryPending() && options.owner.scopeKey() === owner;
    const run = { allowed, committed: false };
    try {
      const result = await runGate.run(run, work);
      if (!run.committed && !sameCycle()) throw crossed();
      return result;
    } catch (error) {
      if (!run.committed && !sameCycle()) throw crossed();
      throw error;
    }
  }

  return {
    settings,
    translationRelaySettings,
    chain,
    hasOneshotProviderCredential: hasCredential,
    reportPluginTaskAuxiliaryFallback: (route: Parameters<typeof service.reportPluginTaskAuxiliaryFallback>[0]) =>
      service.reportPluginTaskAuxiliaryFallback(route),
    oneShotHealth: {
      isAuxiliaryModelTemporarilyUnavailable: (...args: Parameters<typeof routeHealth.isAuxiliaryModelTemporarilyUnavailable>) =>
        routeHealth.isAuxiliaryModelTemporarilyUnavailable(...args),
      captureAuxiliaryHealthObserver: (...args: Parameters<typeof routeHealth.captureAuxiliaryHealthObserver>) =>
        routeHealth.captureAuxiliaryHealthObserver(...args),
      reportAuxiliaryChainOutcome: (outcome: Parameters<typeof service.reportAuxiliaryChainOutcome>[0]) =>
        service.reportAuxiliaryChainOutcome(outcome),
    },
    assertDispatchAllowed() {
      if (!dispatchAllowed()) throw new Error('The auxiliary model request stopped: the profile or account changed');
    },
    ipc: {
      readSettings: () => core.readSettingsForWindow(),
      testSettings: (patch: unknown) => gated(() => core.testAuxiliarySettings(patch)),
      saveSettings: (patch: unknown) => gated(() => core.updateAuxiliarySettings(patch)),
      dismissNotice: (sessionId: unknown, noticeId: unknown) => core.dismissNoticeForWindow(sessionId, noticeId),
      readHealth: () => service.readAuxiliaryModelHealthForWindow(),
      readRouteHealth: (sessionId?: string) => routeHealth.getAuxiliaryModelHealthSnapshot(sessionId),
      readTranslationRelaySettings: () => translationRelaySettings.readTranslationRelaySettingsState(),
      saveTranslationRelaySettings: (patch: unknown) => gated(async () => {
        const next = await translationRelaySettings.writeTranslationRelaySettingsPatch(patch);
        const run = runGate.getStore();
        if (run) run.committed = true;
        options.publish(APP_SETTINGS_CHANGED, {
          section: TRANSLATION_RELAY_SETTINGS_SECTION,
          ownerStamp: options.owner.pushStamp(),
        });
        return next;
      }),
    },
    migration: {
      readState: () => settings.readAuxiliaryModelSettingsState(),
      importSettings: (...args: Parameters<typeof core.importAuxiliaryModelSettings>) =>
        gated(() => core.importAuxiliaryModelSettings(...args)),
    },
  };
}

export type HostAuxiliaryModels = ReturnType<typeof createHostAuxiliaryModels>;
