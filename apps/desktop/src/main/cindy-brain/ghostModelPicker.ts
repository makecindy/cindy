import { randomUUID } from 'node:crypto';
import {
  connectedProvidersForAgent,
  isModelSelectableForNewRoute,
  type ProviderView,
} from '@cindy/model-providers';
import { ghostCindyModelActionApproved, type InstalledGhost } from '../../shared/ghost.js';
import {
  findMatchingDecisionPickerItem,
  isPluginDecisionModelPickerChoice,
  isPluginDecisionModelPickerExtraOptions,
  isPluginDecisionModelPickerInitial,
  isPluginModelPickerRoute,
  toDecisionModelSelection,
  type PluginDecisionModelPickerChoice,
  type PluginDecisionModelPickerExtraOption,
  type PluginDecisionModelPickerInitial,
  type PluginDecisionModelPickerItem,
  type PluginDecisionModelPickerPresentation,
  type PluginDecisionModelPickerResult,
  type PluginModelPickerRequest,
  type PluginModelPickerResult,
  type PluginModelPickerRoute,
} from '../../shared/pluginModelPicker.js';
import {
  PLUGIN_ENGINE_DEFAULT_MODEL,
  isHostModelXaiSubscription,
  isPluginEngineEffort,
  matchesHostModelProviderAllowlist,
  pluginEngineHostProviderIdFromProviderId,
  pluginEngineKeyFromProviderId,
  resolveHostRoutedPluginProviderModel,
  supportsPluginEngineHostModel,
  type PluginEngineView,
} from '../../shared/pluginEngines.js';
import { GHOST_REMOTE_AGENT_MODELS } from './ghostAgentModels.js';

export async function readPluginModelRouteCatalog(
  route: { agentDeviceId?: string },
  sources: {
    local(): Promise<ProviderView[]>;
    remote?: ((agentDeviceId: string) => Promise<ProviderView[]>) | null;
    localAgents(): readonly string[];
  },
): Promise<{ views: ProviderView[]; agents: readonly string[] }> {
  if (route.agentDeviceId) {
    const views = await sources.remote?.(route.agentDeviceId) ?? [];
    return { views, agents: GHOST_REMOTE_AGENT_MODELS };
  }
  return { views: await sources.local(), agents: sources.localAgents() };
}

let agentProvider: () => readonly string[] = () => [];
export function setPluginModelPickerAgentProvider(provider: () => readonly string[]): void {
  agentProvider = provider;
}
export function getPluginModelPickerAgents(): readonly string[] {
  return agentProvider();
}

type PluginEngineReader = (providerId?: string) => Promise<readonly PluginEngineView[]>;
let pluginEnginesProvider: PluginEngineReader = async () => [];
export function setPluginModelPickerPluginEnginesProvider(provider: PluginEngineReader): void {
  pluginEnginesProvider = provider;
}
export function getPluginModelPickerPluginEngines(providerId?: string): Promise<readonly PluginEngineView[]> {
  return pluginEnginesProvider(providerId);
}

export function chooseModelPickerWindow<W>(
  focused: W | null,
  all: readonly W[],
  usable: (win: W) => boolean,
): W | undefined {
  return focused && usable(focused) ? focused : all.find(usable);
}

type AgentBinaryStatus = (agent: string) => Promise<{ binaryReady?: boolean } | null | undefined>;
export type RemotePluginRouteAgentStatus = (agentDeviceId: string, agent: string) => ReturnType<AgentBinaryStatus>;
let agentBinaryStatus: AgentBinaryStatus = async () => null;

export function setPluginRouteAgentStatusProvider(provider: AgentBinaryStatus): void {
  agentBinaryStatus = provider;
}

export async function isPluginRouteHarnessInstalled(
  agent: string,
  agentDeviceId?: string,
  readRemoteStatus?: RemotePluginRouteAgentStatus | null,
): Promise<boolean> {
  if (!agentDeviceId && agent === 'claude-code') return true;
  try {
    const status = agentDeviceId
      ? await readRemoteStatus?.(agentDeviceId, agent)
      : await agentBinaryStatus(agent);
    return status?.binaryReady !== false;
  } catch {
    return true;
  }
}

export interface PluginModelPickerTarget {
  id: string | number;
  supportsRemoteRoutes?: boolean;
  supportsDecisionPicker?: boolean;
  allowClear?: boolean;
  isCurrent?(): boolean;
  send(request: PluginModelPickerRequest, cancel: () => void): boolean;
  sendDecision?(request: PluginDecisionModelPickerPresentation, cancel: () => void): boolean;
  updateDecision?(request: PluginDecisionModelPickerPresentation): void;
  dismiss(requestId: string): void;
}

export function isPluginEngineModelRouteAvailable(
  route: PluginModelPickerRoute,
  engines: readonly PluginEngineView[],
  views?: readonly ProviderView[],
): boolean {
  if (route.agentKind !== 'acp' || route.fastMode !== false) return false;
  const key = pluginEngineKeyFromProviderId(route.providerId);
  if (!key) return false;
  const engine = engines.find((item) => item.key === key || item.providerId === route.providerId);
  if (!engine || engine.suspended || engine.availability.state === 'unavailable') return false;
  const model = route.model.trim();
  if (!model) return false;
  const hostProviderId = pluginEngineHostProviderIdFromProviderId(route.providerId);
  if (hostProviderId) {
    if (engine.accountProviderOf || engine.key.includes('~')) return false;
    if (model === PLUGIN_ENGINE_DEFAULT_MODEL) return false;
    if (views) {
      const view = views.find((item) => item.id === hostProviderId);
      if (!view) return false;
      const resolved = resolveHostRoutedPluginProviderModel(engine, view, model);
      if (!resolved) return false;
      if (route.effort && (!isPluginEngineEffort(route.effort) || !resolved.efforts.includes(route.effort))) {
        return false;
      }
      return true;
    }
    if (!supportsPluginEngineHostModel(engine, hostProviderId, model)) return false;
    if (!matchesHostModelProviderAllowlist(engine.hostModelRouting?.providers, hostProviderId, {
      enterpriseByok: hostProviderId.startsWith('byok-'),
      xai: () => isHostModelXaiSubscription(hostProviderId),
    })) return false;
    if (route.effort && !isPluginEngineEffort(route.effort)) return false;
    return true;
  }
  if (engine.disabledModels?.some((item) => item.id === model)) return false;
  if (model === PLUGIN_ENGINE_DEFAULT_MODEL) {
    if (engine.defaultModelAllowed === false) return false;
  } else if (!engine.models.some((item) => item.id === model)) {
    return false;
  }
  if (route.effort) {
    const offered = engine.models.find((item) => item.id === model)?.efforts ?? [];
    if (!isPluginEngineEffort(route.effort) || !offered.includes(route.effort)) return false;
  }
  return true;
}

export function isPluginModelPickerRouteAvailable(
  route: PluginModelPickerRoute,
  views: ProviderView[],
  agents: readonly string[],
  pluginEngines?: readonly PluginEngineView[],
): boolean {
  if (route.agentKind === 'acp') {
    return isPluginEngineModelRouteAvailable(route, pluginEngines ?? [], views);
  }
  const agent = route.agentKind === 'cc' ? 'claude-code' : route.agentKind;
  if (!agents.includes(agent)) return false;
  const provider = connectedProvidersForAgent(views, agent).find((p) => p.id === route.providerId);
  const model = provider?.models[agent]?.find((m) => m.id === route.model);
  return (
    !!provider &&
    !!model &&
    isModelSelectableForNewRoute(model, { userProvider: provider.source === 'user' }) &&
    (!route.effort || model.efforts.includes(route.effort as never)) &&
    (!route.fastMode ||
      (model.supportsFastMode === true &&
        (route.fastMode !== 'ultrafast' ||
          (agent === 'codex' && model.supportsUltrafastMode === true))))
  );
}

export async function isGhostCardModelRouteAvailable(
  route: PluginModelPickerRoute,
  sources: {
    localViews(): Promise<ProviderView[]>;
    localAgents(): readonly string[];
    localPluginEngines?: PluginEngineReader;
    locations?: (() => Promise<{ locations: readonly { agentDeviceId: string }[] }>) | null;
    remoteViews?: ((agentDeviceId: string) => Promise<ProviderView[]>) | null;
    remotePluginEngines?: ((agentDeviceId: string) => Promise<readonly PluginEngineView[]>) | null;
  },
): Promise<boolean> {
  const { agentDeviceId, ...base } = route;
  if (base.agentKind === 'acp') {
    const isHostRouted = !!pluginEngineHostProviderIdFromProviderId(base.providerId);
    if (!agentDeviceId) {
      const engines = await sources.localPluginEngines?.(base.providerId) ?? [];
      const views = isHostRouted ? await sources.localViews() : undefined;
      return isPluginEngineModelRouteAvailable(base, engines, views);
    }
    if (isHostRouted) return false;
    if (!sources.locations || !sources.remotePluginEngines) return false;
    const { locations } = await sources.locations();
    if (!locations.some((location) => location.agentDeviceId === agentDeviceId)) return false;
    return isPluginEngineModelRouteAvailable(base, await sources.remotePluginEngines(agentDeviceId));
  }
  if (!agentDeviceId) return isPluginModelPickerRouteAvailable(base, await sources.localViews(), sources.localAgents());
  if (!sources.locations || !sources.remoteViews) return false;
  const { locations } = await sources.locations();
  if (!locations.some((location) => location.agentDeviceId === agentDeviceId)) return false;
  return isPluginModelPickerRouteAvailable(base, await sources.remoteViews(agentDeviceId), GHOST_REMOTE_AGENT_MODELS);
}

interface PendingAgent {
  kind: 'agent';
  request: PluginModelPickerRequest;
  target: PluginModelPickerTarget;
  current(): boolean;
  finish(result: PluginModelPickerResult): void;
}

interface PendingDecision {
  kind: 'decisions';
  request: PluginDecisionModelPickerPresentation;
  target: PluginModelPickerTarget;
  allowRemote: boolean;
  extraOptionIds: ReadonlySet<string>;
  models: PluginDecisionModelPickerItem[];
  current(): boolean;
  finish(result: PluginDecisionModelPickerResult): void;
}

type Pending = PendingAgent | PendingDecision;

export class GhostModelPicker {
  private pending?: Pending;

  constructor(
    private readonly deps: {
      getGhost(id: string): InstalledGhost | null;
      installation(id: string): string | null;
      target(ghostId: string, mobilePageId?: string): PluginModelPickerTarget | null;
      available(route: PluginModelPickerRoute): Promise<boolean>;
      listLocalDecisionModels?(): PluginDecisionModelPickerItem[];
      listRemoteDecisionModels?(agentDeviceId?: string): Promise<PluginDecisionModelPickerItem[]>;
      timeoutMs?: number;
      now?(): number;
    },
  ) {}

  async request(
    ghostId: string,
    raw: unknown = {},
    isCurrent = () => true,
    signal?: AbortSignal,
    pageTarget?: PluginModelPickerTarget,
  ): Promise<PluginModelPickerResult> {
    const fail = (
      errorCode: Extract<PluginModelPickerResult, { ok: false }>['errorCode'],
      message: string,
    ): PluginModelPickerResult => ({ ok: false, errorCode, message });
    const ghost = this.deps.getGhost(ghostId),
      installation = this.deps.installation(ghostId);
    const current = () =>
      isCurrent() &&
      !signal?.aborted &&
      installation !== null &&
      this.deps.installation(ghostId) === installation &&
      this.deps.getGhost(ghostId)?.enabled === true;
    if (!ghost?.enabled || !current())
      return fail('PERMISSION_DENIED', 'Plugin is no longer available');
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
      return fail('INVALID_REQUEST', 'Invalid model picker options');
    const options = raw as Record<string, unknown>;
    if (
      Object.keys(options).some((k) => !['type', 'initial', 'mobilePageId', 'allowRemote'].includes(k)) ||
      (options.allowRemote !== undefined && typeof options.allowRemote !== 'boolean') ||
      (options.initial !== undefined && !isPluginModelPickerRoute(options.initial)) ||
      (!!(options.initial as PluginModelPickerRoute | undefined)?.agentDeviceId && options.allowRemote !== true) ||
      (options.mobilePageId !== undefined &&
        (typeof options.mobilePageId !== 'string' ||
          !options.mobilePageId ||
          options.mobilePageId.length > 128))
    )
      return fail('INVALID_REQUEST', 'Invalid model picker options');
    if (this.pending) return fail('BUSY', 'A model picker is already open');
    const now = this.deps.now?.() ?? Date.now();
    let target: PluginModelPickerTarget | null;
    try {
      target = pageTarget ?? this.deps.target(ghostId, options.mobilePageId as string | undefined);
    } catch {
      target = null;
    }
    if (!target) return fail('UNAVAILABLE', 'No active Host page is available');
    if ((options.initial as PluginModelPickerRoute | undefined)?.agentDeviceId && target.supportsRemoteRoutes !== true)
      return fail('UNAVAILABLE', 'Update Cindy on the controller to edit a remote model selection');
    const requestCurrent = () => current() && (target.isCurrent?.() ?? true);
    const request: PluginModelPickerRequest = {
      requestId: randomUUID(),
      ghostId,
      ghostName: ghost.manifest.name,
      ...(options.allowRemote === true ? { allowRemote: true } : {}),
      ...(options.initial ? { initial: { ...(options.initial as PluginModelPickerRoute) } } : {}),
      expiresAt: now + (this.deps.timeoutMs ?? 90_000),
    };
    return new Promise((resolve) => {
      const cancel = () => finish(fail('CANCELLED', 'Model selection was cancelled'));
      const timer = setTimeout(cancel, this.deps.timeoutMs ?? 90_000);
      const finish = (result: PluginModelPickerResult) => {
        if (this.pending?.request.requestId !== request.requestId) return;
        this.pending = undefined;
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
        try {
          target.dismiss(request.requestId);
        } catch {
        }
        resolve(result);
      };
      this.pending = { kind: 'agent', request, target, current: requestCurrent, finish };
      signal?.addEventListener('abort', cancel, { once: true });
      try {
        if (!target.send(request, cancel))
          finish(fail('UNAVAILABLE', 'The model picker could not be opened'));
        else if (!requestCurrent()) cancel();
      } catch {
        finish(fail('UNAVAILABLE', 'The model picker could not be opened'));
      }
    });
  }

  async requestDecision(
    ghostId: string,
    raw: unknown = {},
    isCurrent = () => true,
    signal?: AbortSignal,
    pageTarget?: PluginModelPickerTarget,
  ): Promise<PluginDecisionModelPickerResult> {
    const fail = (
      errorCode: Extract<PluginDecisionModelPickerResult, { ok: false }>['errorCode'],
      message: string,
    ): PluginDecisionModelPickerResult => ({ ok: false, errorCode, message });
    const ghost = this.deps.getGhost(ghostId),
      installation = this.deps.installation(ghostId);
    const current = () =>
      isCurrent() &&
      !signal?.aborted &&
      installation !== null &&
      this.deps.installation(ghostId) === installation &&
      ghostCindyModelActionApproved(this.deps.getGhost(ghostId), 'decisions');
    if (!ghostCindyModelActionApproved(ghost, 'decisions') || !current())
      return fail('PERMISSION_DENIED', 'Plugin is not approved to use decision models');
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
      return fail('INVALID_REQUEST', 'Invalid decision model picker options');
    const options = raw as Record<string, unknown>;
    const allowRemote = options.allowRemote === undefined ? true : options.allowRemote;
    if (
      Object.keys(options).some((k) => !['initial', 'allowRemote', 'extraOptions', 'mobilePageId'].includes(k)) ||
      typeof allowRemote !== 'boolean' ||
      (options.initial !== undefined && !isPluginDecisionModelPickerInitial(options.initial)) ||
      (!!(options.initial as PluginDecisionModelPickerInitial | undefined)?.agentDeviceId && allowRemote !== true) ||
      (options.extraOptions !== undefined && !isPluginDecisionModelPickerExtraOptions(options.extraOptions)) ||
      (options.mobilePageId !== undefined &&
        (typeof options.mobilePageId !== 'string' ||
          !options.mobilePageId ||
          options.mobilePageId.length > 128))
    )
      return fail('INVALID_REQUEST', 'Invalid decision model picker options');
    if (this.pending) return fail('BUSY', 'A model picker is already open');
    const now = this.deps.now?.() ?? Date.now();
    let target: PluginModelPickerTarget | null;
    try {
      target = pageTarget ?? this.deps.target(ghostId, options.mobilePageId as string | undefined);
    } catch {
      target = null;
    }
    if (!target || target.supportsDecisionPicker !== true || !target.sendDecision)
      return fail('UNAVAILABLE', 'Decision model picker is not available on this page');
    if ((options.initial as PluginDecisionModelPickerInitial | undefined)?.agentDeviceId && target.supportsRemoteRoutes !== true)
      return fail('UNAVAILABLE', 'Update Cindy on the controller to edit a remote model selection');
    const requestCurrent = () => current() && (target.isCurrent?.() ?? true);
    let localModels: PluginDecisionModelPickerItem[] = [];
    try {
      localModels = this.deps.listLocalDecisionModels ? this.deps.listLocalDecisionModels() : [];
    } catch {
      localModels = [];
    }
    const rawExtra = (options.extraOptions as PluginDecisionModelPickerExtraOption[] | undefined) ?? [];
    const extraOptions = rawExtra.map((item) => {
      const description = typeof item.description === 'string' ? item.description.trim() : '';
      return {
        id: item.id.trim(),
        label: item.label.trim(),
        ...(description ? { description } : {}),
        selected: item.selected === true,
      };
    });
    const extraOptionIds = new Set(extraOptions.map((item) => item.id));
    const remoteEnabled = allowRemote === true && typeof this.deps.listRemoteDecisionModels === 'function';
    const initialInput = options.initial as PluginDecisionModelPickerInitial | undefined;
    const normalizedInitial: PluginDecisionModelPickerInitial | undefined = initialInput
      ? {
          model: initialInput.model.trim(),
          ...(initialInput.providerId ? { providerId: initialInput.providerId.trim() } : {}),
          ...(initialInput.agentDeviceId ? { agentDeviceId: initialInput.agentDeviceId } : {}),
        }
      : undefined;
    const request: PluginDecisionModelPickerPresentation = {
      kind: 'decisions',
      requestId: randomUUID(),
      ghostId,
      ghostName: ghost!.manifest.name,
      ...(allowRemote === true ? { allowRemote: true } : {}),
      ...(normalizedInitial ? { initial: normalizedInitial } : {}),
      ...(extraOptions.length ? { extraOptions } : {}),
      models: [...localModels],
      ...(remoteEnabled ? { remoteLoading: true } : {}),
      expiresAt: now + (this.deps.timeoutMs ?? 90_000),
    };
    return new Promise((resolve) => {
      const cancel = () => finish(fail('CANCELLED', 'Model selection was cancelled'));
      const timer = setTimeout(cancel, this.deps.timeoutMs ?? 90_000);
      const finish = (result: PluginDecisionModelPickerResult) => {
        if (this.pending?.request.requestId !== request.requestId) return;
        this.pending = undefined;
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
        try {
          target.dismiss(request.requestId);
        } catch {
        }
        resolve(result);
      };
      const pendingEntry: PendingDecision = {
        kind: 'decisions',
        request,
        target,
        allowRemote,
        extraOptionIds,
        models: [...localModels],
        current: requestCurrent,
        finish,
      };
      this.pending = pendingEntry;
      signal?.addEventListener('abort', cancel, { once: true });
      let opened = false;
      try {
        opened = target.sendDecision!(request, cancel);
      } catch {
        opened = false;
      }
      if (!opened) {
        finish(fail('UNAVAILABLE', 'The model picker could not be opened'));
        return;
      }
      if (!requestCurrent()) {
        cancel();
        return;
      }
      if (remoteEnabled && this.deps.listRemoteDecisionModels) {
        void this.deps.listRemoteDecisionModels().then(
          (remoteModels) => {
            if (this.pending !== pendingEntry) return;
            if (!requestCurrent()) {
              cancel();
              return;
            }
            let refreshedLocal = localModels;
            try {
              if (this.deps.listLocalDecisionModels) refreshedLocal = this.deps.listLocalDecisionModels();
            } catch {
            }
            const merged = [...refreshedLocal, ...remoteModels];
            pendingEntry.models = merged;
            const updated: PluginDecisionModelPickerPresentation = {
              ...pendingEntry.request,
              models: merged,
              remoteLoading: false,
            };
            pendingEntry.request = updated;
            try {
              target.updateDecision?.(updated);
            } catch {
            }
          },
          () => {
            if (this.pending !== pendingEntry) return;
            if (!requestCurrent()) {
              cancel();
              return;
            }
            const updated: PluginDecisionModelPickerPresentation = {
              ...pendingEntry.request,
              remoteLoading: false,
            };
            pendingEntry.request = updated;
            try {
              target.updateDecision?.(updated);
            } catch {
            }
          },
        );
      }
    });
  }

  async resolve(
    senderId: string | number,
    requestId: string,
    route: unknown,
    options?: { cleared?: boolean; decisionChoice?: unknown; replyCurrent?: () => boolean },
  ): Promise<{ handled: boolean; accepted: boolean }> {
    if (options?.replyCurrent?.() === false) return { handled: false, accepted: false };
    const pending = this.pending;
    if (!pending || pending.request.requestId !== requestId || pending.target.id !== senderId)
      return { handled: false, accepted: false };
    if (!pending.current()) {
      pending.finish({
        ok: false,
        errorCode: 'PERMISSION_DENIED',
        message: 'Plugin or account changed',
      });
      return { handled: true, accepted: false };
    }
    if (pending.kind === 'decisions') {
      if (options?.cleared === true) {
        if (route !== null || options.decisionChoice !== undefined || pending.target.allowClear !== true) {
          return { handled: true, accepted: false };
        }
        pending.finish({ ok: true, selection: null, cleared: true });
        return { handled: true, accepted: true };
      }
      if (route === null && options?.decisionChoice === undefined) {
        pending.finish({
          ok: false,
          errorCode: 'CANCELLED',
          message: 'Model selection was cancelled',
        });
        return { handled: true, accepted: true };
      }
      if (route !== null || !isPluginDecisionModelPickerChoice(options?.decisionChoice)) {
        return { handled: true, accepted: false };
      }
      const choice: PluginDecisionModelPickerChoice = options.decisionChoice;
      if (choice.kind === 'extra') {
        if (!pending.extraOptionIds.has(choice.id)) {
          return { handled: true, accepted: false };
        }
        pending.finish({ ok: true, selection: null, extraOptionId: choice.id });
        return { handled: true, accepted: true };
      }
      if (choice.agentDeviceId && !pending.allowRemote) {
        return { handled: true, accepted: false };
      }
      if (choice.agentDeviceId) {
        const listed = findMatchingDecisionPickerItem(pending.models, choice);
        if (!listed) return { handled: true, accepted: false };
        let verified: PluginDecisionModelPickerItem | undefined = listed;
        if (this.deps.listRemoteDecisionModels) {
          let liveRemote: PluginDecisionModelPickerItem[] = [];
          try {
            liveRemote = await this.deps.listRemoteDecisionModels(choice.agentDeviceId);
          } catch {
            liveRemote = [];
          }
          if (this.pending !== pending || options?.replyCurrent?.() === false) return { handled: false, accepted: false };
          if (!pending.current()) {
            pending.finish({
              ok: false,
              errorCode: 'PERMISSION_DENIED',
              message: 'Plugin or account changed',
            });
            return { handled: true, accepted: false };
          }
          verified = findMatchingDecisionPickerItem(liveRemote, choice);
        }
        if (!verified) return { handled: true, accepted: false };
        pending.finish({ ok: true, selection: toDecisionModelSelection(verified) });
        return { handled: true, accepted: true };
      }
      let pool: readonly PluginDecisionModelPickerItem[];
      if (this.deps.listLocalDecisionModels) {
        try {
          pool = this.deps.listLocalDecisionModels();
        } catch {
          pool = [];
        }
      } else {
        pool = pending.models.filter((item) => !item.agentDeviceId);
      }
      const matched = findMatchingDecisionPickerItem(pool, choice);
      if (!matched) return { handled: true, accepted: false };
      pending.finish({ ok: true, selection: toDecisionModelSelection(matched) });
      return { handled: true, accepted: true };
    }
    if (options?.decisionChoice !== undefined) {
      return { handled: true, accepted: false };
    }
    if (options?.cleared === true) {
      if (route !== null || pending.target.allowClear !== true) {
        return { handled: true, accepted: false };
      }
      pending.finish({ ok: true, route: null, cleared: true });
      return { handled: true, accepted: true };
    }
    if (route === null) {
      pending.finish({
        ok: false,
        errorCode: 'CANCELLED',
        message: 'Model selection was cancelled',
      });
      return { handled: true, accepted: true };
    }
    if (!isPluginModelPickerRoute(route)) return { handled: true, accepted: false };
    if (route.agentDeviceId && !pending.request.allowRemote) return { handled: true, accepted: false };
    const selection = { ...route };
    let available = false;
    try {
      available = await this.deps.available(selection);
    } catch {
    }
    if (this.pending !== pending || options?.replyCurrent?.() === false) return { handled: false, accepted: false };
    if (!pending.current()) {
      pending.finish({
        ok: false,
        errorCode: 'PERMISSION_DENIED',
        message: 'Plugin or account changed',
      });
      return { handled: true, accepted: false };
    }
    if (!available) return { handled: true, accepted: false };
    pending.finish({ ok: true, route: selection });
    return { handled: true, accepted: true };
  }

  cancel(ghostId?: string): void {
    if (this.pending && (ghostId === undefined || this.pending.request.ghostId === ghostId))
      this.pending.finish({
        ok: false,
        errorCode: 'CANCELLED',
        message: 'Model selection was cancelled',
      });
  }
}
