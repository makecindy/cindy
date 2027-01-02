import { z } from 'zod';
import type { Catalog, ModelDisableOverrides } from '@cindy/model-providers';

import {
  isValidAuxiliaryModelListInput,
  isValidAuxiliaryModelRefInput,
  type AuxiliaryModelOption,
  type AuxiliaryModelSettings,
  type AuxiliaryModelSettingsPatch,
  type AuxiliaryModelSettingsState,
  type AuxiliaryModelSettingsTestResult,
} from '../../shared/auxiliaryModelSettings.js';
import { decodeCatalogModelPin } from '../../shared/catalogModelPin.js';
import { isIpcError } from '../../shared/ipc-errors.js';
import {
  getUtilityModelProfile,
  isUtilityModelProviderKind,
  utilityTransportLabel,
} from '../../shared/utilityModelProfiles.js';
import { AUXILIARY_MODEL_CHAIN_MAX, auxiliaryRouteRefId, parseAuxiliaryModelRef } from '../../shared/auxiliaryModelChain.js';
import { auxiliaryFailureReason } from '../../shared/auxiliaryModelHealth.js';
import type { AppSettingsSection, AppSettingsWriteGuard } from '../app-settings/service.js';
import { validateTitleOutput } from '../maker-host/title-output-validation.js';
import type { LockedPublication } from '../maker-host/override-settings-file.js';
import type { createAuxiliaryModelSettingsStore } from '../utility-model/auxiliaryModelSettingsStoreCore.js';
import type { buildAuxiliaryRouteOptions } from '../utility-model/auxiliaryRouteRefsCore.js';
import { trustedHttpError } from '../utility-model/auxiliaryUpstreamError.js';
import type { createOneShotCandidates } from '../utility-model/oneShotCandidatesCore.js';
import {
  isRemoteUtilityRoute, type RemoteUtilityRoute, type RemoteUtilityRouteDescription,
} from '../utility-model/remoteUtilityTextTypes.js';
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

export interface AuxiliaryModelImportState {
  customizedKeys: readonly string[];
  value: { models: readonly string[] };
}

export interface AuxiliaryModelSettingsPorts {
  ownerScopeKey(): string;
  isSessionBoundaryPending(): boolean;
  getCatalog(): Catalog;
  cindyAiProviderName(): string;
  readModelDisableOverrides(): ModelDisableOverrides | undefined;
  readProviderOrder(): readonly string[];
  hasCredential: OneshotCredentialProbe;
  isRouteDisabled: OneShot['isUtilityRouteDisabled'];
  isRoutePaymentRequired: OneShot['isUtilityRoutePaymentRequired'];
  readSettings: SettingsStore['readAuxiliaryModelSettings'];
  readSettingsState: SettingsStore['readAuxiliaryModelSettingsState'];
  writeSettingsPatch: SettingsStore['writeAuxiliaryModelSettingsPatch'];
  captureRoutes: OneShot['captureAuxiliaryRoutes'];
  requestText: RequestUtilityText;
  getMaker(): Promise<Parameters<RequestUtilityText>[0]>;
  expandRouteRef(routeId: string): string[];
  buildRouteOptions: typeof buildAuxiliaryRouteOptions;
  refreshModelGroups(): Promise<unknown> | undefined;
  getEffectiveChain(): EffectiveAuxiliaryModelChain;
  recoverTestedRoutes(refs: readonly string[]): void;
  retainRoutes(chain: EffectiveAuxiliaryModelChain, saved: boolean): void;
  dismissNotice(sessionId: string, noticeId: number): void;
  refreshHealth(): void;
  remote?: {
    options(): AuxiliaryModelOption[];
    describe(route: RemoteUtilityRoute): RemoteUtilityRouteDescription;
    refresh(): Promise<unknown>;
    refreshInBackground(): void;
  };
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
    for (const option of ports.remote?.options() ?? []) {
      availableIds.add(option.id);
      result.push(option);
    }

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
      const remote = isRemoteUtilityRoute(decoded) ? ports.remote?.describe(decoded) : undefined;
      const agentSuffix = decoded.agentKind === 'codex' ? 'Codex' : decoded.agentKind === 'pi' ? 'Pi' : 'Claude Code';
      const modelName = remote?.modelName ?? decoded.model;
      const group = remote?.sourceName ?? decoded.providerId;
      result.push({
        id: pin,
        label: `${agentSuffix} · ${modelName} · ${group}`,
        group,
        providerId: decoded.providerId,
        agentKind: decoded.agentKind,
        modelId: decoded.model,
        modelName,
        budget: false,
        subscription: false,
        agentSuffix,
        available: remote?.status === 'ready' || remote?.status === 'unknown',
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
    verifiedRefs?: Map<string, (() => boolean) | undefined>,
  ): Promise<AuxiliaryModelSettingsTestResult> {
    const owner = ports.ownerScopeKey();
    const current = () => !ports.isSessionBoundaryPending() && owner === ports.ownerScopeKey() && (deps?.stillCurrent?.() ?? true);
    const requestText = deps?.requestText ?? ports.requestText;
    const patch = parseAuxiliaryModelSettingsPatch(rawPatch, allowedPins, persistedPins);
    const maker = deps?.maker ?? (await ports.getMaker());
    const models = patch.models ?? [];
    for (const ref of models) {
      const routeId = auxiliaryRouteRefId(ref);
      const expanded = routeId !== null ? ports.expandRouteRef(routeId) : null;
      if (expanded && expanded.length === 0) return { ok: false, model: ref, reason: 'model_unavailable' };
      const target = expanded ? expanded[0]! : ref;
      const parsed = parseAuxiliaryModelRef(target);
      if (!parsed || !current()) return { ok: false, model: ref, reason: 'request_failed' };
      if (parsed.kind === 'catalog' && parsed.route.agentDeviceId && !ports.remote) return { ok: false, model: ref, reason: 'unsupported_transport' };
      const route = parsed.kind === 'profile' ? { pinnedProfileId: parsed.id } : parsed.route;
      const guard = expanded && verifiedRefs ? ports.captureRoutes([target]) : undefined;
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
      verifiedRefs?.set(target, guard);
    }
    return { ok: true, tested: models };
  }

  let latestSave = 0;

  async function saveAuxiliaryModelSettings(
    rawPatch: unknown,
    allowedPins: ReadonlySet<string>,
    persistedPins: ReadonlySet<string> = new Set(),
    deps?: Parameters<typeof testAuxiliaryModelSettings>[3],
    guard?: AppSettingsWriteGuard,
    reservedRevision?: number,
  ): Promise<AuxiliaryModelSettingsTestResult> {
    const owner = ports.ownerScopeKey();
    const patch = parseAuxiliaryModelSettingsPatch(rawPatch, allowedPins, persistedPins);
    const revision = reservedRevision ?? ++latestSave;
    const models = patch.models ?? [];
    const verifiedRefs = new Map<string, (() => boolean) | undefined>();
    const routesCurrent = ports.captureRoutes(models);
    if (models.length > 0) {
      const test = await testAuxiliaryModelSettings(rawPatch, allowedPins, persistedPins, {
        ...deps, stillCurrent: () => revision === latestSave && routesCurrent(),
      }, verifiedRefs);
      if (!test.ok) return test;
    }
    const assertCurrent = () => {
      if (ports.isSessionBoundaryPending() || ports.ownerScopeKey() !== owner) throwIpcError('INVALID_PARAMS', 'Session changed');
      if (!routesCurrent()) throwIpcError('INVALID_PARAMS', 'The selected connection changed during testing');
      if (revision !== latestSave) throwIpcError('INVALID_PARAMS', 'A newer auxiliary model configuration was requested');
      guard?.assertUnchanged();
    };
    assertCurrent();
    const written = await ports.writeSettingsPatch(patch, assertCurrent);
    if (ports.ownerScopeKey() === owner && !ports.isSessionBoundaryPending()) {
      const effective = ports.getEffectiveChain();
      const tested = [...verifiedRefs];
      if (written && revision === latestSave && effective.source === 'custom' && tested.length > 0
        && routesCurrent() && tested.every(([ref, valid]) => effective.refs.includes(ref) && (!valid || valid()))) {
        ports.recoverTestedRoutes([...verifiedRefs.keys()]);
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
      options: [...ports.buildRouteOptions(usable, models), ...modelOptions],
    };
  }

  function routeRefIds(): string[] {
    return ports.buildRouteOptions(new Map(), []).map((option) => option.id);
  }

  function allowedPins(): Set<string> {
    return new Set(
      buildTextOneshotPinOptions(
        ports.getCatalog(),
        ports.readModelDisableOverrides(),
        ports.readProviderOrder(),
        undefined,
        'auxiliary',
      ).map((option) => option.id).concat(routeRefIds(), (ports.remote?.options() ?? []).map((option) => option.id)),
    );
  }

  function requestsUnknownRemotePin(rawPatch: unknown): boolean {
    const models = (rawPatch as { models?: unknown } | null | undefined)?.models;
    if (!ports.remote || !Array.isArray(models)) return false;
    const known = new Set(ports.remote.options().map((option) => option.id));
    return models.some((ref: unknown) => {
      const route = typeof ref === 'string' && !known.has(ref) ? decodeCatalogModelPin(ref) : null;
      return !!route && isRemoteUtilityRoute(route);
    });
  }

  async function loadRemotePins(): Promise<void> {
    const owner = ports.ownerScopeKey();
    await ports.remote?.refresh();
    if (ports.isSessionBoundaryPending() || ports.ownerScopeKey() !== owner) throwIpcError('INVALID_PARAMS', 'Session changed');
  }

  async function readSettingsForWindow(): Promise<AuxiliaryModelSettingsState> {
    try {
      ports.remote?.refreshInBackground();
      await ports.refreshModelGroups()?.catch(() => undefined);
      return settingsWire();
    } catch (error) {
      if (isIpcError(error)) throw error;
      ports.log.warn('failed to read auxiliary model settings', { error });
      throwIpcError('INTERNAL', 'Failed to read auxiliary model settings');
    }
  }

  async function updateAuxiliarySettings(rawPatch: unknown, guard?: AppSettingsWriteGuard) {
    try {
      const reservedRevision = requestsUnknownRemotePin(rawPatch) ? ++latestSave : undefined;
      if (reservedRevision !== undefined) {
        await loadRemotePins();
        if (reservedRevision !== latestSave) throwIpcError('INVALID_PARAMS', 'A newer auxiliary model configuration was requested');
      }
      const allowed = allowedPins();
      const persistedPins = new Set(ports.readSettings().models);
      const result = await saveAuxiliaryModelSettings(rawPatch, allowed, persistedPins, undefined, guard, reservedRevision);
      if (!result.ok) return result;
      ports.refreshHealth();
      return settingsWire();
    } catch (error) {
      if (isIpcError(error)) throw error;
      ports.log.warn('failed to write auxiliary model settings', { error });
      throwIpcError('INTERNAL', 'Failed to save auxiliary model settings');
    }
  }

  async function importAuxiliaryModelSettings(
    select: (current: AuxiliaryModelImportState) => unknown,
    guard?: { assertWritable(): void; publishLocked?: LockedPublication },
  ): Promise<boolean> {
    const owner = ports.ownerScopeKey();
    const allowed = allowedPins();
    const assertCurrent = () => {
      if (ports.isSessionBoundaryPending() || ports.ownerScopeKey() !== owner) throwIpcError('INVALID_PARAMS', 'Session changed');
      guard?.assertWritable();
    };
    assertCurrent();
    const written = await ports.writeSettingsPatch((current) => {
      const models = select(current);
      if (!Array.isArray(models)) return null;
      const saved = current.value.models;
      const persisted = new Set(saved);
      const next: string[] = [];
      for (const entry of models) {
        if (next.length >= AUXILIARY_MODEL_CHAIN_MAX) break;
        if (!isValidAuxiliaryModelRefInput(entry) || next.includes(entry)) continue;
        if (!isUtilityModelProviderKind(entry) && !allowed.has(entry) && !persisted.has(entry)) continue;
        next.push(entry);
      }
      if (next.length === 0 || JSON.stringify(next) === JSON.stringify(saved)) return null;
      return { models: next };
    }, assertCurrent, guard?.publishLocked);
    if (!written) return false;
    if (ports.ownerScopeKey() === owner && !ports.isSessionBoundaryPending()) {
      ports.retainRoutes(ports.getEffectiveChain(), true);
    }
    ports.refreshHealth();
    return true;
  }

  async function testAuxiliarySettings(rawPatch: unknown): Promise<AuxiliaryModelSettingsTestResult> {
    try {
      if (requestsUnknownRemotePin(rawPatch)) await loadRemotePins();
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
    read: () => ports.remote ? ports.remote.refresh().then(settingsWire) : settingsWire(),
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
    importAuxiliaryModelSettings,
    dismissNoticeForWindow,
    runtimeSettingsSection,
  };
}
