/**
 * The auxiliary-model chain's settings, connection test and health in the Node Host, built from the
 * desktop's shared cores (auxiliaryModelSettingsCore.ts, auxiliaryModelRouteHealthCore.ts,
 * auxiliaryModelHealthServiceCore.ts) over this profile. One instance per Host process, as the
 * desktop has one per app: the route health and the chain health live here only, and the one-shot
 * requests of every agent graph report to them (auto-review.ts).
 *
 * In client mode the Host is the only writer of the settings file. While a Cindy desktop app
 * running on its own uses this profile (coexistence plan A):
 * - reads answer from the file and the cached sign-ins without migrating or repairing anything, and
 *   without refreshing the model groups first; a saved smart route expands to its last known pick
 *   (model-groups.ts isProfileHeld), and a full provider view already being built reads as the
 *   read-only one from the hold on (provider-config.ts publicViews);
 * - test and save are refused before any request. A hold or owner switch that begins while they run
 *   stops the next send: the core's pre-dispatch check sees it, and the send itself checks it again
 *   in the same synchronous step (`assertDispatchAllowed`): on the HTTP routes at each send of the
 *   one-shot fetch, redirect hops included (outbound-fetch.ts admittedOutboundUndiciFetch), on the
 *   Maker path at each agent write (`dispatchAdmitted`, Codex: app-server thread/start and
 *   turn/start). The save is stopped inside the settings lock, in the same synchronous step as the
 *   commit. A test or save a hold crossed answers with the hold error, never a result of the crossed
 *   run (a stopped test would read as a failed model). A save already committed when the hold
 *   began answers with its result: the hold only blocks what has not happened yet, and an owner
 *   change is refused by the route's final check (409). A test runs only when a window asks.
 */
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
import type { DataOwnerPushStamp } from '../../../desktop/src/shared/dataOwnerPush.js';
import { createHostAuxiliaryModelChain } from './auxiliary-model-chain.js';
import { holdError, type ProfileHold } from './profile-hold.js';
import type { createHostProviderConfig } from './provider-config.js';

type OneShot = ReturnType<typeof createOneShotCandidates>;
type Maker = Parameters<OneShot['requestUtilityText']>[0];

/** Words for a test or save that a hold crossed and that has since been released. */
const HOLD_CROSSED = 'A Cindy desktop app used this data while the request ran; try again';

export interface HostAuxiliaryModelsOptions {
  userDataDir: string;
  expandRouteRef(routeId: string): string[];
  refreshModelGroups(): Promise<unknown> | undefined;
  getCatalog: AuxiliaryModelSettingsPorts['getCatalog'];
  readModelDisableOverrides: AuxiliaryModelSettingsPorts['readModelDisableOverrides'];
  readProviderOrder(): readonly string[];
  /** The credential reads of the one-shot probe (oneshotProviderUsabilityCore.ts). */
  credentials: OneshotProviderUsabilityPorts;
  isCindyAiPaymentRequired(model: string, agentKind?: string): boolean;
  cindyAiProviderName(): string;
  owner: { scopeKey(): string; pushStamp(): DataOwnerPushStamp; boundaryPending(): boolean };
  hold: { reason(): ProfileHold | null; generation(): number };
  /** The current agent graph's one-shot requests and Maker; null before the owner runtime is up. */
  agent(): { oneShot: OneShot; maker: Maker } | null;
  publish(channel: string, payload: unknown): void;
  log: { warn(message: string, details: { error: unknown }): void };
}

/**
 * Whether the OpenAI (Codex) sign-in can run a one-shot request, as the desktop's
 * hasChatgptOneshotReadiness (codex-oauth-readiness.ts) over this profile's Codex home. While held
 * the binding is read without repairing it.
 */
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

/**
 * The one-shot credential probe's reads over this Host's provider config. The Host runs no
 * subscription pool. While held, the xAI and OpenAI sign-ins read their bindings without repairing
 * them, as the read-only provider views do (provider-config.ts publicViews).
 */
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
  // The gate of the test or save this async context runs for; none outside them.
  // `committed` is the receipt of the save this run made, set once the settings file is replaced.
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
  /**
   * The Maker the core sends through, with this run's gate as each one-shot's synchronous admission:
   * the agent checks it in the same step as each write (Codex: app-server thread/start and turn/start),
   * after the core's awaited pre-dispatch check, which a hold or owner switch can outdate.
   */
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
    // Inside a test or save whose hold cycle ended this reads as a pending boundary, so the core's
    // own pre-dispatch check (the only one on the maker.oneShot path) stops, and so does its save
    // check, which runs again inside the settings lock in the same synchronous step as the commit.
    isSessionBoundaryPending: () => options.owner.boundaryPending() || !dispatchAllowed(),
    getCatalog: () => options.getCatalog(),
    cindyAiProviderName: () => options.cindyAiProviderName(),
    readModelDisableOverrides: () => options.readModelDisableOverrides(),
    readProviderOrder: () => options.readProviderOrder(),
    hasCredential,
    // Before the owner runtime is up a saved profile pin shows as unavailable.
    isRouteDisabled: (...args) => options.agent()?.oneShot.isUtilityRouteDisabled(...args) ?? true,
    isRoutePaymentRequired: (...args) => options.agent()?.oneShot.isUtilityRoutePaymentRequired(...args) ?? false,
    readSettings: () => settings.readAuxiliaryModelSettings(),
    readSettingsState: () => settings.readAuxiliaryModelSettingsState(),
    writeSettingsPatch: async (...args) => {
      await settings.writeAuxiliaryModelSettingsPatch(...args);
      const run = runGate.getStore();
      if (run) run.committed = true;
    },
    captureRoutes: (...args) => agent().oneShot.captureAuxiliaryRoutes(...args),
    requestText: (...args) => agent().oneShot.requestUtilityText(...args),
    getMaker: async () => admitted(agent().maker),
    expandRouteRef: routeId => options.expandRouteRef(routeId),
    buildRouteOptions: (...args) => buildAuxiliaryRouteOptions(...args),
    // While held a read keeps the model groups as they are: their refresh reads the full provider views,
    // which repair sign-in bindings (provider-config.ts publicViews) and ask the other computers.
    refreshModelGroups: () => (options.hold.reason() ? undefined : options.refreshModelGroups()),
    getEffectiveChain: () => chain.getEffectiveAuxiliaryModelChain(),
    recoverTestedRoutes: refs => routeHealth.recoverTestedAuxiliaryRoutes(refs),
    retainRoutes: (effective, saved) => routeHealth.retainAuxiliaryModelRoutes(effective, saved),
    dismissNotice: (sessionId, noticeId) => routeHealth.dismissAuxiliaryModelNotice(sessionId, noticeId),
    refreshHealth: () => service.refreshAuxiliaryModelHealth(),
    log: options.log,
  });

  /**
   * Runs a test or save inside one hold cycle and one owner: refused while held, and every send and
   * the commit check the gate in the same synchronous step as they happen. A run a hold crossed
   * fails with the hold error: a stopped test answers as a failed model, not as stopped. Once its
   * save is committed the result is delivered whatever the hold does afterwards; an owner change
   * is refused by the route's final check.
   */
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
    chain,
    /** The three health ports of the one-shot requests (oneShotCandidatesCore.ts). */
    oneShotHealth: {
      isAuxiliaryModelTemporarilyUnavailable: (...args: Parameters<typeof routeHealth.isAuxiliaryModelTemporarilyUnavailable>) =>
        routeHealth.isAuxiliaryModelTemporarilyUnavailable(...args),
      captureAuxiliaryHealthObserver: (...args: Parameters<typeof routeHealth.captureAuxiliaryHealthObserver>) =>
        routeHealth.captureAuxiliaryHealthObserver(...args),
      reportAuxiliaryChainOutcome: (outcome: Parameters<typeof service.reportAuxiliaryChainOutcome>[0]) =>
        service.reportAuxiliaryChainOutcome(outcome),
    },
    /** Called by the one-shot fetch port in the same synchronous step as each send. */
    assertDispatchAllowed() {
      if (!dispatchAllowed()) throw new Error('The auxiliary model request stopped: the profile or account changed');
    },
    /** Handlers of the six settings and health channels (ipc-bindings/maker-auxiliary-models.ts). */
    ipc: {
      readSettings: () => core.readSettingsForWindow(),
      testSettings: (patch: unknown) => gated(() => core.testAuxiliarySettings(patch)),
      saveSettings: (patch: unknown) => gated(() => core.updateAuxiliarySettings(patch)),
      dismissNotice: (sessionId: unknown, noticeId: unknown) => core.dismissNoticeForWindow(sessionId, noticeId),
      readHealth: () => service.readAuxiliaryModelHealthForWindow(),
      readRouteHealth: (sessionId?: string) => routeHealth.getAuxiliaryModelHealthSnapshot(sessionId),
    },
  };
}

export type HostAuxiliaryModels = ReturnType<typeof createHostAuxiliaryModels>;
