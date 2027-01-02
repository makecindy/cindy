import type { DeviceView } from '@cindy/device-link';
import type { RemoteSessionLiveActivity } from '@cindy/maker-shared/session-list';
import type { ChatActor } from '@/chat/chatServerClient';
import { selectCarPlayCompanion } from '@/carplay/companion';
import type { MobileMakerTransport } from '@/device-link/mobileMakerTransport';
import { formatCompactTokens as formatSharedCompactTokens } from '@cindy/maker-shared/usage-format';
import {
  defaultPermissionModeForNewSessionAgent,
  hostDraftRuntimeFromDefaults,
  NEW_SESSION_AGENT_OPTIONS,
  pickAgentDefaultRuntime,
  resolvePermissionModeForNewSessionAgent,
  serializeNewSessionDeviceOptions,
  type NewSessionAgentKind,
  type NewTaskDefaultPermission,
} from '@/session/newSession';
import { buildMobileModelSections, flattenProviderSections } from '@/session/providerModelSections';
import { buildQueuedTextMessage } from '@/session/inputProjection';
import { trackSessionStart } from '@/session/sessionStarting';
import type { RemoteSerializedAttachment, RemoteSession } from '@/session/types';
import { quotaOverviewSources } from '@/widgets/usageQuota';
import type { UsageWidgetStore } from '@/widgets/usageWidgetSync';
import type {
  ShortcutBackgroundRequest,
  ShortcutBackgroundResponse,
  ShortcutForegroundAction,
  ShortcutStagedAttachment,
} from './native';
import {
  isShortcutComputer,
  rankShortcutComputers,
  selectTopPriorityTask,
} from './shortcutCatalog';

export interface RemoteBotLookupResult {
  status?: string;
  canonicalSessionId?: string;
  templateId?: string;
}

export type ShortcutMakerClient = Pick<
  MobileMakerTransport,
  'createSession' | 'getSession' | 'getNewMakerDefaults' | 'listAvailableAgents' | 'listProviders'
> & {
  input: Pick<MobileMakerTransport['input'], 'enqueue'>;
};

export interface ShortcutBackgroundDeps {
  isAuthenticated: () => boolean;
  readDeviceList: () => Promise<readonly DeviceView[]>;
  openLink: (deviceId: string) => Promise<unknown>;
  makerFor: (deviceId: string, preSend: () => void) => ShortcutMakerClient;
  invokeBotGet: (deviceId: string, botId: string, preSend: () => void) => Promise<RemoteBotLookupResult | null>;
  listActors: () => Promise<readonly ChatActor[]>;
  cindyPresetIds: (actors: readonly ChatActor[]) => Promise<readonly string[]>;
  getPreferredDeviceId: () => string | null;
  getPreferredAgentKind?: () => NewSessionAgentKind | null;
  readDefaultPermission?: () => Promise<NewTaskDefaultPermission | null>;
  uploadAttachment: (
    file: ShortcutStagedAttachment,
    deviceId: string,
    signal: AbortSignal,
  ) => Promise<RemoteSerializedAttachment>;
  cleanupAttachments: (requestId: string) => void;
  buildSessionLink: (deviceId: string, sessionId: string) => string;
  readHomeSessions: () => readonly RemoteSession[];
  getSessionActivity: (session: RemoteSession) => RemoteSessionLiveActivity | null | undefined;
  fetchTaskActivityCounts?: () => Promise<{
    waitingCount: number;
    unreadCount: number;
    runningCount: number;
  } | null>;
  refreshUsageWidgets?: () => Promise<boolean>;
  readUsageWidgetStore: () => UsageWidgetStore | null;
  createSessionId: () => string;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const DEFAULT_AGENT_ORDER: readonly NewSessionAgentKind[] = NEW_SESSION_AGENT_OPTIONS.map((o) => o.kind);

function deviceLabel(device: DeviceView): string {
  return (device.name || device.selfName || device.deviceId).trim();
}

function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0';
  if (tokens < 1_000) return String(Math.round(tokens));
  return formatSharedCompactTokens(tokens).replace(/k$/, 'K');
}

function notYetConnected(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === 'NOT_CONNECTED' || code === 'PEER_UNAVAILABLE' || code === 'LINK_NOT_READY') {
    return true;
  }
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /not connected|peer.*offline|link.*not.*ready|disconnected/i.test(message);
}

async function resolveHeadlessSessionRuntime(
  maker: ShortcutMakerClient,
  preferredAgent: NewSessionAgentKind | null,
  defaultPermission: NewTaskDefaultPermission | null,
): Promise<{
  agentKind: NewSessionAgentKind;
  model: string;
  effort?: string;
  providerId?: string;
  permissionMode: string;
}> {
  const [availableAgents, providersResult] = await Promise.all([
    maker.listAvailableAgents().catch(() => null),
    maker.listProviders(undefined, { background: false }).catch(() => null),
  ]);

  const permissionFor = (agentKind: NewSessionAgentKind) => defaultPermission
    ? resolvePermissionModeForNewSessionAgent(agentKind, defaultPermission)
    : defaultPermissionModeForNewSessionAgent(agentKind);

  const orderedAgents: NewSessionAgentKind[] = [];
  if (preferredAgent && DEFAULT_AGENT_ORDER.includes(preferredAgent)) {
    orderedAgents.push(preferredAgent);
  }
  for (const kind of DEFAULT_AGENT_ORDER) {
    if (!orderedAgents.includes(kind)) orderedAgents.push(kind);
  }
  const candidates = availableAgents && availableAgents.length > 0
    ? orderedAgents.filter((kind) => availableAgents.includes(kind))
    : orderedAgents;

  const providers = providersResult?.providers ?? [];
  const visibilityOverrides = providersResult?.modelVisibilityOverrides ?? null;
  const catalogReady = providersResult !== null;

  for (const agentKind of candidates) {
    const rawDefaults = await maker.getNewMakerDefaults(agentKind).catch(() => null);
    const hostRuntime = hostDraftRuntimeFromDefaults(rawDefaults, agentKind);
    const sections = buildMobileModelSections({
      providers,
      agentKind,
      visibilityOverrides: visibilityOverrides ?? undefined,
    }).sections;
    const modelRows = flattenProviderSections(sections);
    const picked = pickAgentDefaultRuntime({
      agentKind,
      hostRuntime,
      modelRows,
      providers,
      currentEffort: hostRuntime?.effort ?? '',
      catalogReady,
      visibilityOverrides,
    });
    const model = picked.model.trim() || hostRuntime?.model?.trim() || '';
    if (model) {
      return {
        agentKind: picked.agentKind,
        model,
        ...(picked.effort ? { effort: picked.effort } : {}),
        ...(picked.providerId ? { providerId: picked.providerId } : {}),
        permissionMode: permissionFor(picked.agentKind),
      };
    }
  }

  const fallbackAgent = candidates[0] ?? 'claude-code';
  return {
    agentKind: fallbackAgent,
    model: 'default',
    permissionMode: permissionFor(fallbackAgent),
  };
}

function selectTargetComputer(
  devices: readonly DeviceView[],
  requestedDeviceId: string | undefined,
  preferredDeviceId: string | null,
): { ok: true; device: DeviceView } | { ok: false; errorCode: 'computer_offline' | 'no_online_computer'; deviceName?: string } {
  const computers = rankShortcutComputers(devices, preferredDeviceId);
  if (requestedDeviceId && requestedDeviceId !== 'auto') {
    const exact = devices.find((d) => d.deviceId === requestedDeviceId);
    if (!exact || !isShortcutComputer(exact) || !exact.online) {
      return {
        ok: false,
        errorCode: 'computer_offline',
        ...(exact ? { deviceName: deviceLabel(exact) } : {}),
      };
    }
    return { ok: true, device: exact };
  }
  const online = computers.find((c) => c.online);
  if (!online) {
    return { ok: false, errorCode: 'no_online_computer' };
  }
  return { ok: true, device: online };
}

async function matchCompanionActor(
  actors: readonly ChatActor[],
  resolveCindyPresetIds: ShortcutBackgroundDeps['cindyPresetIds'],
  companionId?: string,
  botId?: string,
): Promise<ChatActor | null> {
  const bots = actors.filter((actor) => actor.kind === 'bot' && !!actor.externalId);
  if (companionId && companionId !== 'default') {
    return bots.find((actor) => actor.id === companionId) ?? null;
  }
  if (botId) {
    const matches = bots.filter((actor) => actor.externalId === botId);
    return matches.length === 1 ? matches[0]! : null;
  }
  const preset = bots.find((actor) => actor.externalId === 'cindy-default');
  return preset ?? selectCarPlayCompanion(bots, null, await resolveCindyPresetIds(bots));
}

export async function executeShortcutBackgroundRequest(
  request: ShortcutBackgroundRequest,
  deps: ShortcutBackgroundDeps,
  opts: { untilMs: number; signal?: AbortSignal; isRequestPending?: () => boolean },
): Promise<ShortcutBackgroundResponse> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const checkDeadline = () => {
    if (opts.signal?.aborted || now() >= opts.untilMs || opts.isRequestPending?.() === false) {
      throw new Error('SHORTCUT_DEADLINE_EXCEEDED');
    }
    if (!deps.isAuthenticated()) throw new Error('SHORTCUT_AUTH_CHANGED');
  };
  const retryRead = async <T,>(fn: () => Promise<T>): Promise<T> => {
    for (;;) {
      checkDeadline();
      try {
        return await fn();
      } catch (error) {
        if (!notYetConnected(error) || now() + 500 >= opts.untilMs) throw error;
        await sleep(500);
      }
    }
  };

  if (!deps.isAuthenticated()) {
    if (request.kind === 'send_task' || request.kind === 'message_companion') {
      deps.cleanupAttachments(request.id);
    }
    return { ok: false, errorCode: 'not_signed_in' };
  }

  try {
    checkDeadline();
    if (request.kind === 'send_task') {
      const prompt = (request.prompt ?? '').trim();
      const attachments = request.attachments ?? [];
      if (!prompt && attachments.length === 0) {
        return { ok: false, errorCode: 'empty_input' };
      }

      const devices = await retryRead(() => deps.readDeviceList());
      const selection = selectTargetComputer(devices, request.deviceId, deps.getPreferredDeviceId());
      if (!selection.ok) {
        return {
          ok: false,
          errorCode: selection.errorCode,
          ...(selection.deviceName ? { deviceName: selection.deviceName } : {}),
        };
      }
      const target = selection.device;
      const targetName = deviceLabel(target);

      await retryRead(() => deps.openLink(target.deviceId));
      const maker = deps.makerFor(target.deviceId, checkDeadline);
      const runtime = await resolveHeadlessSessionRuntime(
        maker,
        deps.getPreferredAgentKind?.() ?? null,
        await deps.readDefaultPermission?.().catch(() => null) ?? null,
      );

      const abortController = new AbortController();
      const uploadSignal = opts.signal ?? abortController.signal;
      const uploaded: RemoteSerializedAttachment[] = [];
      for (const file of attachments) {
        checkDeadline();
        uploaded.push(await deps.uploadAttachment(file, target.deviceId, uploadSignal));
      }

      checkDeadline();
      const sessionId = deps.createSessionId();
      const createOpts = {
        id: sessionId,
        agentKind: runtime.agentKind,
        model: runtime.model,
        ...(runtime.effort ? { effort: runtime.effort } : {}),
        ...(runtime.providerId ? { providerId: runtime.providerId } : {}),
        permissionMode: runtime.permissionMode,
        workspaceKind: 'dialogue' as const,
      };
      const clientId = `shortcut:${request.id}`;
      const resolvedSessionId = await trackSessionStart(sessionId, clientId, async () => {
        const created = await maker.createSession(createOpts);
        checkDeadline();
        const resolvedSessionId = created.sessionId || sessionId;
        const remoteSession: RemoteSession = await maker.getSession(resolvedSessionId).catch(() => ({
          id: resolvedSessionId,
          userId: '',
          title: prompt.slice(0, 60) || targetName,
          workingDir: created.workDir ?? '',
          workspaceKind: 'dialogue' as const,
          model: runtime.model,
          effort: runtime.effort ?? '',
          permissionMode: runtime.permissionMode,
          fastMode: false,
          agentKind: runtime.agentKind === 'claude-code' ? 'cc' : runtime.agentKind,
          providerId: runtime.providerId,
          status: 'active' as const,
          createdAt: new Date(now()).toISOString(),
          updatedAt: new Date(now()).toISOString(),
          userSendAt: null,
          deviceLinkDeviceId: target.deviceId,
        }));
        const item = buildQueuedTextMessage(
          remoteSession,
          prompt,
          new Date(now()),
          clientId,
          { attachments: uploaded },
        );
        checkDeadline();
        await maker.input.enqueue(resolvedSessionId, item, { sendAtMs: now() });
        return resolvedSessionId;
      }, () => false);
      const deepLink = deps.buildSessionLink(target.deviceId, resolvedSessionId);
      return {
        ok: true,
        sessionId: resolvedSessionId,
        deviceId: target.deviceId,
        deviceName: targetName,
        deepLink,
      };
    }

    if (request.kind === 'message_companion') {
      const message = (request.message ?? '').trim();
      const attachments = request.attachments ?? [];
      if (!message && attachments.length === 0) {
        return { ok: false, errorCode: 'empty_input' };
      }

      const [actors, devices] = await Promise.all([
        retryRead(() => deps.listActors()),
        retryRead(() => deps.readDeviceList()).catch(() => [] as readonly DeviceView[]),
      ]);
      checkDeadline();
      const actor = await matchCompanionActor(
        actors,
        deps.cindyPresetIds,
        request.companionId,
        request.botId,
      );
      checkDeadline();
      if (!actor?.homeDeviceId) {
        return { ok: false, errorCode: 'companion_unavailable' };
      }
      const host = devices.find((d) => d.deviceId === actor.homeDeviceId);
      if (host && (!host.online || !host.remoteControlEnabled)) {
        return {
          ok: false,
          errorCode: 'computer_offline',
          deviceName: deviceLabel(host),
        };
      }
      const deviceId = actor.homeDeviceId;
      const hostName = host ? deviceLabel(host) : '';

      await retryRead(() => deps.openLink(deviceId));
      const profile = await retryRead(() =>
        deps.invokeBotGet(deviceId, actor.externalId, checkDeadline),
      );
      if (!profile || profile.status !== 'active' || !profile.canonicalSessionId) {
        return { ok: false, errorCode: 'companion_unavailable' };
      }

      const maker = deps.makerFor(deviceId, checkDeadline);
      const session = await retryRead(() => maker.getSession(profile.canonicalSessionId!));
      if (!session) {
        return { ok: false, errorCode: 'companion_unavailable' };
      }

      const abortController = new AbortController();
      const uploadSignal = opts.signal ?? abortController.signal;
      const uploaded: RemoteSerializedAttachment[] = [];
      for (const file of attachments) {
        checkDeadline();
        uploaded.push(await deps.uploadAttachment(file, deviceId, uploadSignal));
      }

      const item = buildQueuedTextMessage(
        session,
        message,
        new Date(now()),
        `shortcut:${request.id}`,
        { attachments: uploaded },
      );
      checkDeadline();
      await maker.input.enqueue(profile.canonicalSessionId, item, { sendAtMs: now() });
      const deepLink = deps.buildSessionLink(deviceId, profile.canonicalSessionId);
      return {
        ok: true,
        sessionId: profile.canonicalSessionId,
        deviceId,
        deviceName: hostName,
        companionName: actor.name,
        deepLink,
      };
    }

    if (request.kind === 'get_task_status') {
      const [serverCounts, devices] = await Promise.all([
        request.refreshLive !== false && deps.fetchTaskActivityCounts
          ? deps.fetchTaskActivityCounts().catch(() => null)
          : Promise.resolve(null),
        deps.readDeviceList().catch(() => [] as readonly DeviceView[]),
      ]);
      checkDeadline();
      const deviceNames = new Map(devices.map((d) => [d.deviceId, deviceLabel(d)]));
      const local = selectTopPriorityTask(
        deps.readHomeSessions(),
        deps.getSessionActivity,
        deps.buildSessionLink,
        deviceNames,
      );
      const waitingCount = serverCounts?.waitingCount ?? local.waitingCount;
      const unreadCount = serverCounts?.unreadCount ?? local.unreadCount;
      const runningCount = serverCounts?.runningCount ?? local.runningCount;
      return {
        ok: true,
        waitingCount,
        unreadCount,
        runningCount,
        ...(local.topTask
          ? {
              topTaskTitle: local.topTask.title,
              ...(local.topTask.deviceName ? { topTaskDeviceName: local.topTask.deviceName } : {}),
              topTaskLink: local.topTask.deepLink,
            }
          : {}),
      };
    }

    if (request.kind === 'get_quota_summary') {
      if (request.refreshLive && deps.refreshUsageWidgets) {
        await deps.refreshUsageWidgets().catch(() => false);
      }
      checkDeadline();
      const store = deps.readUsageWidgetStore();
      if (!store) {
        return { ok: false, errorCode: 'failed' };
      }
      const requested =
        request.deviceId && request.deviceId !== 'auto' ? request.deviceId : null;
      const targetId = requested ?? store.autoDeviceId ?? store.computers[0]?.id ?? null;
      const state = targetId ? store.states[targetId] : null;
      if (!targetId || !state || state.kind !== 'snapshot') {
        return { ok: false, errorCode: 'failed' };
      }
      const computerName =
        state.deviceName ||
        store.computers.find((c) => c.id === targetId)?.name ||
        targetId;
      const sources = quotaOverviewSources(state.snapshot);
      const parts = sources.slice(0, 4).map((source) => {
        const value = source.value ?? source.label ?? '—';
        const unit = source.value == null ? '' : (source.unit ?? '');
        const formatted = unit === '%' ? `${value}%` : unit ? `${value} ${unit}` : value;
        return `${source.name} ${formatted}`;
      });
      const subscriptionPercents = sources
        .filter((s) => s.kind === 'subscription' && (s.unit === '%' || s.reserve))
        .map((s) => (s.reserve ? 0 : Math.round(Math.min(1, Math.max(0, s.fill)) * 100)));
      const lowestRemainingPercent =
        subscriptionPercents.length > 0 ? Math.min(...subscriptionPercents) : undefined;
      const days = state.snapshot.usage?.days ?? [];
      const daily = state.snapshot.usage?.daily ?? [];
      const date = new Date(now());
      const localDay = [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-');
      const tokens = daily[days.indexOf(localDay)]?.tokens;
      const todayTokens = tokens && formatCompactTokens(tokens.reduce(
        (total, value) => total + (Number.isFinite(value) ? value : 0),
        0,
      ));
      const summaryLines = [
        parts.length > 0 ? `${computerName}: ${parts.join(', ')}` : '',
        todayTokens ? `${todayTokens} tokens` : '',
      ].filter(Boolean);
      return {
        ok: true,
        computerName,
        ...(lowestRemainingPercent !== undefined ? { lowestRemainingPercent } : {}),
        ...(todayTokens ? { todayTokens } : {}),
        summary: summaryLines.join(' · ') || computerName,
      };
    }

    return { ok: false, errorCode: 'failed' };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error ?? '');
    if (msg === 'SHORTCUT_DEADLINE_EXCEEDED') {
      return { ok: false, errorCode: 'timed_out' };
    }
    if (msg === 'SHORTCUT_AUTH_CHANGED') {
      return { ok: false, errorCode: 'not_signed_in' };
    }
    return {
      ok: false,
      errorCode: 'failed',
      errorMessage: msg.slice(0, 240),
    };
  } finally {
    if (request.kind === 'send_task' || request.kind === 'message_companion') {
      deps.cleanupAttachments(request.id);
    }
  }
}

export interface ShortcutForegroundDeps {
  navigate: (route: { pathname: string; params?: Record<string, string> }) => void;
  cancelColdStartRestore: () => void;
  readDeviceList: () => Promise<readonly DeviceView[]>;
  getPreferredDeviceId: () => string | null;
  readHomeSessions: () => readonly RemoteSession[];
  getSessionActivity: (session: RemoteSession) => RemoteSessionLiveActivity | null | undefined;
  buildSessionLink: (deviceId: string, sessionId: string) => string;
  listActors: () => Promise<readonly ChatActor[]>;
  cindyPresetIds: ShortcutBackgroundDeps['cindyPresetIds'];
  openLink: (deviceId: string) => Promise<unknown>;
  invokeBotGet: (deviceId: string, botId: string) => Promise<RemoteBotLookupResult | null>;
  startVoiceCall: (target: {
    deviceId: string;
    deviceName: string;
    botId: string;
    botName: string;
    sessionId: string;
    origin: 'phone';
  }) => boolean;
}

async function buildNewSessionRouteParams(
  deps: ShortcutForegroundDeps,
  opts: { deviceId?: string; deviceName?: string; initialText?: string },
): Promise<Record<string, string>> {
  const devices = await deps.readDeviceList().catch(() => [] as readonly DeviceView[]);
  const ranked = rankShortcutComputers(devices, deps.getPreferredDeviceId());
  const deviceOptions = ranked.map((device) => ({
    deviceId: device.deviceId,
    name: deviceLabel(device),
  }));
  const params: Record<string, string> = {};
  if (deviceOptions.length > 0) {
    params.deviceOptions = serializeNewSessionDeviceOptions(deviceOptions);
  }
  const explicitId = opts.deviceId && opts.deviceId !== 'auto' ? opts.deviceId : undefined;
  if (explicitId) {
    const matched = devices.find((device) => device.deviceId === explicitId);
    params.deviceId = explicitId;
    params.deviceExplicit = '1';
    const label = matched ? deviceLabel(matched) : opts.deviceName;
    if (label) params.deviceName = label;
  } else {
    const fallback = ranked.find((device) => device.online) ?? ranked[0];
    if (fallback) {
      params.deviceId = fallback.deviceId;
      params.deviceName = deviceLabel(fallback);
    }
  }
  if (opts.initialText) params.draft = opts.initialText;
  return params;
}

export async function executeShortcutForegroundAction(
  action: ShortcutForegroundAction,
  deps: ShortcutForegroundDeps,
): Promise<void> {
  deps.cancelColdStartRestore();

  if (action.kind === 'voice_new_task') {
    const explicitDeviceId =
      action.deviceId && action.deviceId !== 'auto' ? action.deviceId : undefined;
    const params = await buildNewSessionRouteParams(deps, {
      deviceId: explicitDeviceId,
      deviceName: action.deviceName,
      initialText: action.initialText,
    });
    deps.navigate({ pathname: '/sessions/new', params: { ...params, shortcutVoiceId: action.id } });
    return;
  }

  if (action.kind === 'new_task') {
    const params = await buildNewSessionRouteParams(deps, {
      deviceId: action.deviceId,
      deviceName: action.deviceName,
      initialText: action.initialText,
    });
    deps.navigate({ pathname: '/sessions/new', params });
    return;
  }

  if (action.kind === 'open_session') {
    deps.navigate({
      pathname: `/sessions/${encodeURIComponent(action.sessionId)}`,
      params: {
        deviceId: action.deviceId,
        ...(action.deviceName ? { deviceName: action.deviceName } : {}),
      },
    });
    return;
  }

  if (action.kind === 'voice_call') {
    const [actors, devices] = await Promise.all([
      deps.listActors().catch(() => [] as readonly ChatActor[]),
      deps.readDeviceList().catch(() => [] as readonly DeviceView[]),
    ]);
    const actor = await matchCompanionActor(
      actors,
      (bots) => deps.cindyPresetIds(bots).catch(() => []),
      action.companionId,
      action.botId,
    );
    if (!actor?.homeDeviceId) {
      deps.navigate({ pathname: '/devices' });
      return;
    }
    const host = devices.find((d) => d.deviceId === actor.homeDeviceId);
    const hostName = host ? deviceLabel(host) : '';
    try {
      await deps.openLink(actor.homeDeviceId);
      const profile = await deps.invokeBotGet(actor.homeDeviceId, actor.externalId);
      if (profile?.status === 'active' && profile.canonicalSessionId) {
        deps.navigate({
          pathname: `/sessions/${encodeURIComponent(profile.canonicalSessionId)}`,
          params: {
            deviceId: actor.homeDeviceId,
            ...(hostName ? { deviceName: hostName } : {}),
          },
        });
        deps.startVoiceCall({
          deviceId: actor.homeDeviceId,
          deviceName: hostName,
          botId: actor.externalId,
          botName: actor.name,
          sessionId: profile.canonicalSessionId,
          origin: 'phone',
        });
        return;
      }
    } catch {
    }
    deps.navigate({ pathname: '/devices' });
    return;
  }

  if (action.kind === 'open_destination') {
    switch (action.destination) {
      case 'new-task': {
        const params = await buildNewSessionRouteParams(deps, {
          deviceId: action.deviceId,
          deviceName: action.deviceName,
        });
        deps.navigate({ pathname: '/sessions/new', params });
        return;
      }
      case 'usage':
        deps.navigate({ pathname: '/usage' });
        return;
      case 'automations':
        deps.navigate({ pathname: '/automations' });
        return;
      case 'home':
        deps.navigate({ pathname: '/devices' });
        return;
      case 'remote-desktop': {
        const devices = await deps.readDeviceList().catch(() => [] as readonly DeviceView[]);
        const selection = selectTargetComputer(devices, action.deviceId, deps.getPreferredDeviceId());
        if (selection.ok) {
          deps.navigate({
            pathname: `/devices/desktop/${encodeURIComponent(selection.device.deviceId)}`,
            params: { deviceName: deviceLabel(selection.device) },
          });
          return;
        }
        if (action.deviceId && action.deviceId !== 'auto') {
          deps.navigate({
            pathname: `/devices/desktop/${encodeURIComponent(action.deviceId)}`,
            ...(action.deviceName ? { params: { deviceName: action.deviceName } } : {}),
          });
          return;
        }
        deps.navigate({ pathname: '/devices' });
        return;
      }
      case 'pending-tasks':
      default: {
        const devices = await deps.readDeviceList().catch(() => [] as readonly DeviceView[]);
        const deviceNames = new Map(devices.map((d) => [d.deviceId, deviceLabel(d)]));
        const { topTask } = selectTopPriorityTask(
          deps.readHomeSessions(),
          deps.getSessionActivity,
          deps.buildSessionLink,
          deviceNames,
        );
        if (topTask) {
          deps.navigate({
            pathname: `/sessions/${encodeURIComponent(topTask.sessionId)}`,
            params: {
              deviceId: topTask.deviceId,
              ...(topTask.deviceName ? { deviceName: topTask.deviceName } : {}),
            },
          });
          return;
        }
        deps.navigate({ pathname: '/devices' });
        return;
      }
    }
  }
}
