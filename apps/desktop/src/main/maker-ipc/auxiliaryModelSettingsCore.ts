/**
 * Settings for the shared auxiliary-model chain: the options a window may choose from, patch
 * validation, the connection test and the save that runs it. Shared with the Node Host;
 * auxiliary-model-settings.ts builds the single Desktop instance and its IPC. Every port is read
 * when called, never when the settings are created.
 */

import { z } from 'zod';
import type { Catalog, ModelDisableOverrides } from '@cindy/model-providers';

import {
  isValidAuxiliaryModelListInput,
  type AuxiliaryModelOption,
  type AuxiliaryModelSettings,
  type AuxiliaryModelSettingsPatch,
  type AuxiliaryModelSettingsState,
  type AuxiliaryModelSettingsTestResult,
} from '../../shared/auxiliaryModelSettings.js';
import { decodeCatalogModelPin } from '../../shared/catalogModelPin.js';
import { decodeRemoteAuxiliaryModelRef } from '../../shared/remoteAuxiliaryModelRef.js';
import { isIpcError } from '../../shared/ipc-errors.js';
import {
  getUtilityModelProfile,
  isUtilityModelProviderKind,
  utilityTransportLabel,
} from '../../shared/utilityModelProfiles.js';
import { auxiliaryRouteRefId, parseAuxiliaryModelRef } from '../../shared/auxiliaryModelChain.js';
import { auxiliaryFailureReason } from '../../shared/auxiliaryModelHealth.js';
import type { AppSettingsSection, AppSettingsWriteGuard } from '../app-settings/service.js';
import { validateTitleOutput } from '../maker-host/title-output-validation.js';
import type { createAuxiliaryModelSettingsStore } from '../utility-model/auxiliaryModelSettingsStoreCore.js';
import type { buildAuxiliaryRouteOptions } from '../utility-model/auxiliaryRouteRefsCore.js';
import { trustedHttpError } from '../utility-model/auxiliaryUpstreamError.js';
import type { createOneShotCandidates } from '../utility-model/oneShotCandidatesCore.js';
import type { EffectiveAuxiliaryModelChain } from '../utility-model/resolveAuxiliaryModelChainCore.js';
import {
  buildTextOneshotPinOptions,
  type OneshotCredentialProbe,
  type TextOneshotPinOption,
} from '../utility-model/textOneshotPinOptions.js';
import { throwIpcError } from '../utils/ipcValidate.js';

type OneShot = ReturnType<typeof createOneShotCandidates>;
type RequestUtilityText = OneShot['requestUtilityText'];
type SettingsStore = ReturnType<typeof createAuxiliaryModelSettingsStore>;

export interface AuxiliaryModelSettingsPorts {
  /** The signed-in owner; a test or save started for another owner is dropped. */
  ownerScopeKey(): string;
  /** An account switch is under way. */
  isSessionBoundaryPending(): boolean;
  getCatalog(): Catalog;
  /** Display name of the Cindy AI provider in the current locale. */
  cindyAiProviderName(): string;
  readModelDisableOverrides(): ModelDisableOverrides | undefined;
  readProviderOrder(): readonly string[];
  readRemoteCapabilities?(deviceId: string): Promise<{
    allowedRoutes: readonly { providerId: string; agentKind: string; model: string }[];
  } | null>;
  hasCredential: OneshotCredentialProbe;
  isRouteDisabled: OneShot['isUtilityRouteDisabled'];
  isRoutePaymentRequired: OneShot['isUtilityRoutePaymentRequired'];
  readSettings: SettingsStore['readAuxiliaryModelSettings'];
  readSettingsState: SettingsStore['readAuxiliaryModelSettingsState'];
  writeSettingsPatch: SettingsStore['writeAuxiliaryModelSettingsPatch'];
  /** A check that the chosen routes still resolve as they did (oneShotCandidates captureAuxiliaryRoutes). */
  captureRoutes: OneShot['captureAuxiliaryRoutes'];
  requestText: RequestUtilityText;
  getMaker(): Promise<Parameters<RequestUtilityText>[0]>;
  expandRouteRef(routeId: string): string[];
  buildRouteOptions: typeof buildAuxiliaryRouteOptions;
  /** Refresh the merged-provider routes before a window reads the settings. */
  refreshModelGroups(): Promise<unknown> | undefined;
  getEffectiveChain(): EffectiveAuxiliaryModelChain;
  /** Route health (auxiliaryModelRouteHealthCore.ts) and chain health (auxiliaryModelHealthServiceCore.ts). */
  recoverTestedRoutes(refs: readonly string[]): void;
  retainRoutes(chain: EffectiveAuxiliaryModelChain, saved: boolean): void;
  dismissNotice(sessionId: string, noticeId: number): void;
  refreshHealth(): void;
  log: { warn(message: string, details: { error: unknown }): void };
}

function toWireOption(option: TextOneshotPinOption, available: boolean): AuxiliaryModelOption {
  if (
    option.agentKind !== 'codex' &&
    option.agentKind !== 'claude-code' &&
    option.agentKind !== 'pi'
  ) {
    throw new Error(`unsupported auxiliary model agent: ${option.agentKind}`);
  }
  return {
    ...option,
    agentKind: option.agentKind,
    available,
  };
}

export function parseAuxiliaryModelSettingsPatch(
  raw: unknown,
  allowedPins: ReadonlySet<string>,
  persistedPins: ReadonlySet<string> = new Set(),
): AuxiliaryModelSettingsPatch {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throwIpcError('INVALID_PARAMS', 'auxiliary model settings patch required');
  }
  const input = raw as Record<string, unknown>;
  const keys = Object.keys(input);
  if (keys.length === 0 || keys.some((key) => key !== 'models')) {
    throwIpcError('INVALID_PARAMS', 'auxiliary model settings patch has invalid keys');
  }
  if (!isValidAuxiliaryModelListInput(input.models)) {
    throwIpcError('INVALID_PARAMS', 'models must be a unique list of at most 3 auxiliary refs');
  }
  for (const entry of input.models) {
    if (isUtilityModelProviderKind(entry)) continue;
    if (allowedPins.has(entry) || persistedPins.has(entry)) continue;
    throwIpcError('INVALID_PARAMS', 'models contains a catalog pin that is not currently routable');
  }
  return { models: input.models };
}

const AUXILIARY_MODEL_TEST_PROMPT =
  'Create a concise title for a connection test conversation about checking the model connection.';
const AUXILIARY_MODEL_TEST_INSTRUCTIONS =
  'Output only a short title, without quotation marks or ending punctuation.';

export function createAuxiliaryModelSettings(ports: AuxiliaryModelSettingsPorts) {
  function syntheticProfileOption(
    id: string,
    args: {
      catalog: Catalog;
      hasCredential?: OneshotCredentialProbe;
    },
  ): AuxiliaryModelOption {
    const profile = getUtilityModelProfile(id as Parameters<typeof getUtilityModelProfile>[0]);
    const providerId = profile.transport === 'codex-responses' ? 'openai' : 'xd';
    const provider = args.catalog.providers.find((item) => item.id === providerId);
    const available = Boolean(
      provider &&
      args.hasCredential?.(provider, 'codex') &&
      !ports.isRouteDisabled(profile) &&
      !ports.isRoutePaymentRequired(profile),
    );
    return {
      id,
      label: `${profile.model} · ${utilityTransportLabel(profile.transport)}`,
      group: providerId,
      providerId,
      agentKind: 'codex',
      modelId: profile.model,
      modelName: profile.model,
      budget: false,
      subscription: profile.transport === 'codex-responses',
      agentSuffix: 'Codex',
      available,
    };
  }

  /**
   * Return currently usable choices plus any persisted-but-unavailable selections.
   * The latter remain visible and removable without becoming selectable elsewhere.
   */
  function buildAuxiliaryModelOptions(args: {
    settings: AuxiliaryModelSettings;
    catalog: Catalog;
    overrides: ModelDisableOverrides | undefined;
    providerOrder?: readonly string[];
    hasCredential?: OneshotCredentialProbe;
  }): AuxiliaryModelOption[] {
    const available = buildTextOneshotPinOptions(
      args.catalog,
      args.overrides,
      args.providerOrder,
      args.hasCredential,
      'auxiliary',
    );
    const availableIds = new Set(available.map((option) => option.id));
    const result = available.map((option) => toWireOption(option, true));

    const allRoutable = buildTextOneshotPinOptions(
      args.catalog,
      args.overrides,
      args.providerOrder,
      undefined,
      'auxiliary',
    );
    const allById = new Map(allRoutable.map((option) => [option.id, option]));
    for (const pin of args.settings.models) {
      if (availableIds.has(pin)) continue;
      const known = allById.get(pin);
      if (known) {
        result.push(toWireOption(known, false));
        continue;
      }
      if (isUtilityModelProviderKind(pin)) {
        result.push(
          syntheticProfileOption(pin, {
            catalog: args.catalog,
            hasCredential: args.hasCredential,
          }),
        );
        continue;
      }
      const decoded = decodeCatalogModelPin(pin);
      if (!decoded) continue;
      result.push({
        id: pin,
        label: `${decoded.agentKind === 'codex' ? 'Codex' : decoded.agentKind === 'pi' ? 'Pi' : 'Claude Code'} · ${decoded.model} · ${decoded.providerId}`,
        group: decoded.providerId,
        providerId: decoded.providerId,
        agentKind: decoded.agentKind,
        modelId: decoded.model,
        modelName: decoded.model,
        budget: false,
        subscription: false,
        agentSuffix:
          decoded.agentKind === 'codex' ? 'Codex' : decoded.agentKind === 'pi' ? 'Pi' : 'Claude Code',
        available: false,
      });
    }
    return result;
  }

  async function testAuxiliaryModelSettings(
    rawPatch: unknown,
    allowedPins: ReadonlySet<string>,
    persistedPins: ReadonlySet<string> = new Set(),
    deps?: {
      maker?: Parameters<RequestUtilityText>[0];
      requestText?: RequestUtilityText;
      stillCurrent?: () => boolean;
    },
  ): Promise<AuxiliaryModelSettingsTestResult> {
    const owner = ports.ownerScopeKey();
    const current = () => !ports.isSessionBoundaryPending() && owner === ports.ownerScopeKey() && (deps?.stillCurrent?.() ?? true);
    const requestText = deps?.requestText ?? ports.requestText;
    const patch = parseAuxiliaryModelSettingsPatch(rawPatch, allowedPins, persistedPins);
    const maker = deps?.maker ?? (await ports.getMaker());
    const models = patch.models ?? [];
    for (const ref of models) {
      // 一格选的是路由：测路由此刻会先用的那个本机模型；本机一个能用的成员都没有就算这一格不可用。
      const routeId = auxiliaryRouteRefId(ref);
      const expanded = routeId !== null ? ports.expandRouteRef(routeId) : null;
      if (expanded && expanded.length === 0) return { ok: false, model: ref, reason: 'model_unavailable' };
      const parsed = parseAuxiliaryModelRef(expanded ? expanded[0]! : ref);
      if (!parsed || !current()) return { ok: false, model: ref, reason: 'request_failed' };
      if (parsed.kind === 'catalog' && parsed.route.agentDeviceId) return { ok: false, model: ref, reason: 'unsupported_transport' };
      const route = parsed.kind === 'profile' ? { pinnedProfileId: parsed.id } : parsed.route;
      const result = await requestText(maker, AUXILIARY_MODEL_TEST_PROMPT, {
        ...route,
        source: 'auxiliary-model-connection-test',
        maxTokens: 32, timeoutMs: 12_000, disableReasoning: true, reasoningEffort: 'minimal',
        responseInstructions: AUXILIARY_MODEL_TEST_INSTRUCTIONS,
        validateResponse: text => validateTitleOutput(text, 256) !== null,
        beforeDispatch: async () => current(),
        bypassAuxiliaryModelHealth: true,
      });
      if (!result.ok) {
        const attempt = result.attempts.find(item => item.status === 'failed') ?? result.attempts[0];
        const reason = attempt ? auxiliaryFailureReason(attempt)
          : result.reason === 'timeout' ? 'timeout' : 'request_failed';
        if (!current()) throwIpcError('INVALID_PARAMS', 'Session or settings changed');
        return { ok: false, model: ref, reason, ...trustedHttpError(attempt) };
      }
    }
    return { ok: true, tested: models };
  }

  let latestSave = 0;

  /**
   * The persistence boundary owns the connection test. Runtime settings and
   * future IPC callers therefore cannot write a new model chain without first
   * exercising every selected route through the real one-shot dispatcher.
   */
  async function saveAuxiliaryModelSettings(
    rawPatch: unknown,
    allowedPins: ReadonlySet<string>,
    persistedPins: ReadonlySet<string> = new Set(),
    deps?: Parameters<typeof testAuxiliaryModelSettings>[3],
    guard?: AppSettingsWriteGuard,
  ): Promise<AuxiliaryModelSettingsTestResult> {
    const owner = ports.ownerScopeKey();
    const patch = parseAuxiliaryModelSettingsPatch(rawPatch, allowedPins, persistedPins);
    const revision = ++latestSave;
    const models = patch.models ?? [];
    const routesCurrent = ports.captureRoutes(models);
    if (models.length > 0) {
      const test = await testAuxiliaryModelSettings(rawPatch, allowedPins, persistedPins, { ...deps, stillCurrent: () => revision === latestSave && routesCurrent() });
      if (!test.ok) return test;
    }
    const assertCurrent = () => {
      if (ports.isSessionBoundaryPending() || ports.ownerScopeKey() !== owner) throwIpcError('INVALID_PARAMS', 'Session changed');
      if (!routesCurrent()) throwIpcError('INVALID_PARAMS', 'The selected connection changed during testing');
      if (revision !== latestSave) throwIpcError('INVALID_PARAMS', 'A newer auxiliary model configuration was requested');
      // Also checked inside the store lock: a save from an earlier read must not replace a newer one.
      guard?.assertUnchanged();
    };
    assertCurrent();
    await ports.writeSettingsPatch(patch, assertCurrent);
    if (ports.ownerScopeKey() === owner && !ports.isSessionBoundaryPending()) {
      const effective = ports.getEffectiveChain();
      if (effective.source === 'custom' && JSON.stringify(effective.refs) === JSON.stringify(models)) {
        ports.recoverTestedRoutes(models);
      }
      ports.retainRoutes(effective, true);
    }
    return { ok: true, tested: models };
  }


  function settingsWire(): AuxiliaryModelSettingsState {
    const state = ports.readSettingsState();
    const models = Array.isArray(state.value.models) ? state.value.models : [];
    const settings = { models };
    const catalog = ports.getCatalog();
    const modelOptions = buildAuxiliaryModelOptions({
      settings,
      catalog: {
        ...catalog,
        providers: catalog.providers.map((provider) =>
          provider.id === 'xd' ? { ...provider, name: ports.cindyAiProviderName() } : provider,
        ),
      },
      overrides: ports.readModelDisableOverrides(),
      providerOrder: ports.readProviderOrder(),
      hasCredential: ports.hasCredential,
    });
    const usable = new Map(modelOptions.filter((option) => option.available).map((option) => [option.id, option]));
    return {
      models,
      isCustomized: state.isCustomized,
      customizedKeys: state.customizedKeys,
      defaults: state.defaults ?? { models: [] },
      // 智能路由排在具体模型前面，与选模型面板一致。
      options: [...ports.buildRouteOptions(usable, models), ...modelOptions],
    };
  }

  /** 现在能存的路由引用：智能路由里此刻列着的那些(不管成员能不能用，执行前还会再判断)。 */
  function routeRefIds(): string[] {
    return ports.buildRouteOptions(new Map(), []).map((option) => option.id);
  }

  /** Persisted intent ignores transient credential readiness, while execution
   * still validates credentials and fails closed immediately before dispatch. */
  function allowedPins(): Set<string> {
    return new Set(
      buildTextOneshotPinOptions(
        ports.getCatalog(),
        ports.readModelDisableOverrides(),
        ports.readProviderOrder(),
        undefined,
        'auxiliary',
      ).map((option) => option.id).concat(routeRefIds()),
    );
  }

  /** auxiliary-model-settings:get. */
  async function readSettingsForWindow(): Promise<AuxiliaryModelSettingsState> {
    try {
      // 合并整个供应商的路由按供应商目录合成：先让配置读取带上此刻的目录(一秒内的重复读取共用一次，不等别的电脑)。
      await ports.refreshModelGroups()?.catch(() => undefined);
      return settingsWire();
    } catch (error) {
      if (isIpcError(error)) throw error;
      ports.log.warn('failed to read auxiliary model settings', { error });
      throwIpcError('INTERNAL', 'Failed to read auxiliary model settings');
    }
  }

  /** auxiliary-model-settings:set, and the runtime settings section. */
  async function updateAuxiliarySettings(rawPatch: unknown, guard?: AppSettingsWriteGuard) {
    try {
      const owner = ports.ownerScopeKey();
      const allowed = allowedPins();
      const persistedPins = new Set(ports.readSettings().models);
      const input = rawPatch && typeof rawPatch === 'object' ? (rawPatch as { models?: unknown }).models : undefined;
      const readCapabilities = ports.readRemoteCapabilities;
      if (readCapabilities && isValidAuxiliaryModelListInput(input)) {
        // Reuse each device's capability read across the selected models.
        const reads = new Map<string, ReturnType<typeof readCapabilities>>();
        for (const ref of input) {
          if (persistedPins.has(ref)) continue;
          const route = decodeRemoteAuxiliaryModelRef(ref);
          if (!route) continue;
          if (ports.isSessionBoundaryPending() || owner !== ports.ownerScopeKey()) {
            throwIpcError('INVALID_PARAMS', 'Session changed');
          }
          let pending = reads.get(route.deviceId);
          if (!pending) {
            pending = readCapabilities(route.deviceId);
            reads.set(route.deviceId, pending);
          }
          const caps = await pending;
          if (caps?.allowedRoutes.some((candidate) => candidate.providerId === route.providerId
            && candidate.agentKind === route.agentKind && candidate.model === route.model)) allowed.add(ref);
        }
      }
      if (ports.isSessionBoundaryPending() || owner !== ports.ownerScopeKey()) {
        throwIpcError('INVALID_PARAMS', 'Session changed');
      }
      const result = await saveAuxiliaryModelSettings(rawPatch, allowed, persistedPins, undefined, guard);
      if (!result.ok) return result;
      ports.refreshHealth();
      return settingsWire();
    } catch (error) {
      if (isIpcError(error)) throw error;
      ports.log.warn('failed to write auxiliary model settings', { error });
      throwIpcError('INTERNAL', 'Failed to save auxiliary model settings');
    }
  }

  /** auxiliary-model-settings:test. */
  async function testAuxiliarySettings(rawPatch: unknown): Promise<AuxiliaryModelSettingsTestResult> {
    try {
      const allowed = allowedPins();
      return await testAuxiliaryModelSettings(
        rawPatch,
        allowed,
        new Set(ports.readSettings().models),
      );
    } catch (error) {
      if (isIpcError(error)) throw error;
      ports.log.warn('failed to test auxiliary model settings', { error });
      throwIpcError('INTERNAL', '辅助模型连接测试失败');
    }
  }

  /** auxiliary-model-health:dismiss. */
  function dismissNoticeForWindow(sessionId: unknown, noticeId: unknown): void {
    const args = z.tuple([z.string().min(1).max(200), z.number().int().positive()]).safeParse([sessionId, noticeId]);
    if (!args.success) throwIpcError('INVALID_PARAMS', 'Invalid auxiliary notice');
    ports.dismissNotice(...args.data);
  }

  const runtimeUpdate = async (patch: unknown, guard?: AppSettingsWriteGuard) => {
    const result = await updateAuxiliarySettings(patch, guard);
    if ('ok' in result) throwIpcError('INVALID_PARAMS', `Auxiliary model connection test failed (${result.reason})`);
    return result;
  };
  const runtimeSettingsSection: AppSettingsSection = {
    id: 'auxiliary-models',
    title: '辅助模型',
    description: '辅助任务的模型候选顺序。models 使用当前 options 的 id；空数组恢复自动选择。',
    effective: 'next-request',
    schema: z.strictObject({ models: z.array(z.string().min(1).max(1024)).max(3).optional() }),
    read: settingsWire,
    update: runtimeUpdate,
    reset: guard => runtimeUpdate({ models: [] }, guard),
  };

  return {
    buildAuxiliaryModelOptions,
    testAuxiliaryModelSettings,
    saveAuxiliaryModelSettings,
    settingsWire,
    readSettingsForWindow,
    updateAuxiliarySettings,
    testAuxiliarySettings,
    dismissNoticeForWindow,
    runtimeSettingsSection,
  };
}
