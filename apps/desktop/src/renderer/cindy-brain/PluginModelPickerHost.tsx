import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { ErrorNotice } from '@/components/ui/error-notice';
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover';
import type { WebviewTag } from 'electron';
import { ModelRouteSelectorContent } from '@/components/new-chat/ModelRouteSelector';
import { resolveModelGroup, useModelGroups } from '@/features/model-groups/modelGroupsClient';
import { resolveDeviceModelGroup, useDeviceModelGroups } from '@/features/model-groups/remoteModelGroups';
import { MODEL_GROUPS_DEFAULTS, type ModelGroupResolveResult, type ModelGroupSelection } from '../../shared/modelGroups';
import { modelCatalogKey } from '../../shared/controlledModelCatalog';
import { useTransientModelPickerPreferences } from '@/components/new-chat/modelPickerPreferences';
import { useModelPickerAgents } from '@/hooks/useAvailableAgents';
import { usePluginModelPickerEngines } from '@/hooks/usePluginModelPickerEngines';
import { PLUGIN_ENGINE_DEFAULT_MODEL } from '@/lib/pluginEngineSelection';
import { refreshLocalCatalogSnapshot } from '@/lib/localCatalogSnapshot';
import type { Effort } from '@/lib/userPreferences.types';
import type {
  PluginModelPickerRequest,
  PluginModelPickerPresentation,
  PluginModelPickerRoute,
} from '../../shared/pluginModelPicker';

/** Per-model choices on a merged provider row (effort, Fast) that the route applies to its pick. */
type MergedPickContext = { effort?: string; fastMode?: true | 'ultrafast' };

/** A smart route's current pick as the plugin's route; the concrete fields stay a valid fallback. */
function routeFromModelGroup(
  resolved: Extract<ModelGroupResolveResult, { outcome: 'routed' }>,
  modelGroup: string,
): PluginModelPickerRoute {
  const isAcp = resolved.route.agentKind === 'acp';
  return {
    ...(resolved.route.agentDeviceId ? { agentDeviceId: resolved.route.agentDeviceId } : {}),
    providerId: resolved.route.providerId,
    model: isAcp ? (resolved.route.model || PLUGIN_ENGINE_DEFAULT_MODEL) : resolved.route.model,
    agentKind: resolved.route.agentKind,
    effort: resolved.route.effort ?? '',
    fastMode: isAcp ? false : (resolved.route.fastMode ?? false),
    modelGroup,
  };
}

/** The page supplies only an anchor. The Host owns catalogs, favorites and all selector UI. */
export function PluginModelPickerPopover({
  request,
  onAnswer,
}: {
  request: PluginModelPickerPresentation;
  onAnswer(route: PluginModelPickerRoute | null): Promise<{ handled: boolean; accepted: boolean }>;
}) {
  const { t } = useTranslation();
  const [route, setRoute] = useState(request.initial);
  const draft = useRef(request.initial);
  const settled = useRef(false);
  const [error, setError] = useState(false);
  const lock = useRef<'selection' | 'cancel' | null>(null);
  const answerSequence = useRef(0);
  const isAcpRoute = route?.agentKind === 'acp';
  const preferenceStore = useTransientModelPickerPreferences();
  const { config: localGroupsConfig } = useModelGroups();
  const agents = useModelPickerAgents(
    route?.agentKind === 'cc' ? 'claude-code' : (route?.agentKind === 'codex' || route?.agentKind === 'pi' ? route.agentKind : 'codex'),
    modelCatalogKey(isAcpRoute ? undefined : route?.agentDeviceId),
  );
  // A smart route row asks the selector to dismiss right after the click, before the route has
  // picked a source. Dismissal then waits for this pick, which answers (or reports) by itself.
  const groupPicks = useRef(0);
  // Only the latest route pick counts, and only if the draft was not changed while it waited.
  const routeSequence = useRef(0);
  const draftEdits = useRef(0);
  const pickPopoverGroup = async (selection: ModelGroupSelection, context?: MergedPickContext) => {
    groupPicks.current += 1;
    const sequence = ++routeSequence.current;
    const edits = draftEdits.current;
    try {
      const resolved = await resolveModelGroup(
        selection,
        context && Object.keys(context).length > 0 ? context : undefined,
        request.allowRemote ? undefined : { agentDeviceId: null },
      );
      if (sequence !== routeSequence.current || edits !== draftEdits.current) return false;
      if (resolved?.outcome !== 'routed') {
        setError(true);
        return false;
      }
      const next = routeFromModelGroup(resolved, selection.id);
      update(next);
      return await answer(next);
    } finally {
      groupPicks.current -= 1;
    }
  };
  const [anchor, setAnchor] = useState<DOMRect>();
  const answerRef = useRef(onAnswer);
  answerRef.current = onAnswer;
  useEffect(() => {
    const page = request.pageAnchor!;
    const guest = [...document.querySelectorAll('webview')].find((node) => {
      try {
        return (node as WebviewTag).getWebContentsId() === page.guestId;
      } catch {
        return false;
      }
    }) as WebviewTag | undefined;
    if (!guest) {
      void answerRef.current(null);
      return;
    }
    const bounds = guest.getBoundingClientRect();
    const { x, y, width, height } = page.rect;
    const scale = page.zoomFactor ?? 1;
    // Never display an anchor from a different/hidden page or outside this guest's viewport.
    if (
      !bounds.width ||
      !bounds.height ||
      x < 0 ||
      y < 0 ||
      (x + width) * scale > bounds.width + 1 ||
      (y + height) * scale > bounds.height + 1
    ) {
      void answerRef.current(null);
      return;
    }
    setAnchor(
      new DOMRect(bounds.x + x * scale, bounds.y + y * scale, width * scale, height * scale),
    );
    (document.activeElement as HTMLElement | null)?.blur();
    const close = () => {
      void answerRef.current(null);
    };
    const observer = new ResizeObserver(() => {
      const next = guest.getBoundingClientRect();
      if (
        next.width !== bounds.width ||
        next.height !== bounds.height ||
        next.x !== bounds.x ||
        next.y !== bounds.y
      )
        close();
    });
    const scroll = (event: Event) => {
      if (
        event.target === document ||
        event.target === window ||
        (event.target instanceof Element && event.target.contains(guest))
      )
        close();
    };
    observer.observe(guest);
    window.addEventListener('resize', close);
    window.addEventListener('scroll', scroll, true);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', close);
      window.removeEventListener('scroll', scroll, true);
    };
  }, [request.requestId]);
  const answer = async (value: PluginModelPickerRoute | null) => {
    if (settled.current) return true;
    // Cancellation must reach Main even while a remote source is being checked.
    // Its reply supersedes the in-flight selection, whose late result cannot change this UI.
    if (lock.current && (value !== null || lock.current === 'cancel')) return false;
    const sequence = ++answerSequence.current;
    lock.current = value === null ? 'cancel' : 'selection';
    setError(false);
    try {
      const result = await onAnswer(value);
      if (sequence !== answerSequence.current) return false;
      const accepted = result.handled && result.accepted;
      settled.current = accepted;
      if (!accepted) setError(true);
      return accepted;
    } catch {
      if (sequence !== answerSequence.current) return false;
      setError(true);
      return false;
    } finally {
      if (sequence === answerSequence.current) lock.current = null;
    }
  };
  const update = (value: PluginModelPickerRoute) => {
    draftEdits.current += 1;
    draft.current = value;
    setRoute(value);
  };
  const toPluginEngineRoute = (selection: {
    providerId: string;
    modelId?: string;
    effort?: string;
    deviceId?: string;
  }): PluginModelPickerRoute => ({
    ...(selection.deviceId ? { agentDeviceId: selection.deviceId } : {}),
    agentKind: 'acp',
    providerId: selection.providerId,
    model: selection.modelId || PLUGIN_ENGINE_DEFAULT_MODEL,
    effort: selection.effort ?? '',
    fastMode: false,
  });
  const pluginEngines = usePluginModelPickerEngines({
    enabled: true,
    allowRemote: request.allowRemote === true,
    active: route,
    onSelect: async (selection) => {
      const next = toPluginEngineRoute(selection);
      update(next);
      return answer(next);
    },
    onSelectEffort: (selection) => {
      update(toPluginEngineRoute(selection));
      return true;
    },
  });
  const close = () => {
    if (groupPicks.current > 0) return;
    // Parameter edits apply on dismissal; an untouched picker returns cancellation.
    void answer(
      draft.current && JSON.stringify(draft.current) !== JSON.stringify(request.initial)
        ? draft.current
        : null,
    );
  };
  if (!anchor) return null;
  return (
    <Popover
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <PopoverAnchor asChild>
        <span
          aria-hidden
          style={{
            position: 'fixed',
            left: anchor.x,
            top: anchor.y,
            width: anchor.width,
            height: anchor.height,
            pointerEvents: 'none',
          }}
        />
      </PopoverAnchor>
      <PopoverContent
        onEscapeKeyDown={(event) => {
          event.preventDefault();
          void answer(null);
        }}
        side="bottom"
        align="start"
        sideOffset={4}
        collisionPadding={8}
        className="flex min-h-0 w-auto max-h-[var(--radix-popover-content-available-height)] flex-col overflow-hidden rounded-xl border-[var(--model-dropdown-border)] bg-[var(--model-dropdown-bg)] p-0"
      >
        <ModelRouteSelectorContent
          purpose="one-shot"
          sshRemote={!request.allowRemote}
          preferenceStore={preferenceStore}
          agentDeviceId={isAcpRoute ? undefined : route?.agentDeviceId}
          modelId={isAcpRoute ? '' : (route?.model ?? '')}
          currentProviderId={isAcpRoute ? null : (route?.providerId ?? null)}
          vendorKey={route?.agentKind === 'acp' ? undefined : route?.agentKind}
          effort={isAcpRoute ? ('' as Effort) : ((route?.effort ?? '') as Effort)}
          fastMode={isAcpRoute ? false : (route?.fastMode ?? false)}
          unifiedAgents={agents}
          pluginEngines={pluginEngines}
          modelGroups={{
            config: localGroupsConfig,
            active: route?.modelGroup && localGroupsConfig.routes.some((r) => r.id === route.modelGroup)
              ? { type: 'route', id: route.modelGroup }
              : null,
            onSelect: (selection) => { void pickPopoverGroup(selection); },
            // A model under a merged provider route: let the route pick the source (with the row's
            // effort and Fast) and keep the route on the answer. A failed pick keeps the panel open.
            onPickMerged: (selection, context) => pickPopoverGroup(selection, context),
          }}
          onModelChange={() => false}
          onEffortChange={(effort) => {
            if (draft.current) update({ ...draft.current, effort });
          }}
          onFastModeChange={(fastMode) => {
            if (draft.current) update({ ...draft.current, fastMode });
          }}
          onDismiss={close}
          onUnifiedSelect={async ({ providerId, modelId, engine, effort, fast, agentDevice }) => {
            const next = {
              ...(agentDevice?.deviceId ? { agentDeviceId: agentDevice.deviceId } : {}),
              providerId,
              model: modelId,
              agentKind: engine,
              effort: effort ?? '',
              fastMode: fast,
            };
            update(next);
            return answer(next);
          }}
        />
        {error && (
          <ErrorNotice className="m-3" message={t('settings.ghosts.modelPicker.unavailable')} />
        )}
      </PopoverContent>
    </Popover>
  );
}

/** Host-owned presentation: selecting and editing only changes this dialog's draft. */
export function PluginModelPickerDialog({
  request,
  deviceId,
  onAnswer,
}: {
  request: PluginModelPickerRequest;
  deviceId?: string;
  onAnswer(route: PluginModelPickerRoute | null): Promise<{ handled: boolean; accepted: boolean }>;
}) {
  const { t } = useTranslation();
  const [route, setRoute] = useState(request.initial);
  const isAcpRoute = route?.agentKind === 'acp';
  const preferenceStore = useTransientModelPickerPreferences(deviceId);
  const localGroups = useModelGroups(!deviceId);
  const remoteGroups = useDeviceModelGroups(deviceId ?? null, !!deviceId);
  const dialogGroupsConfig = deviceId ? remoteGroups.config ?? MODEL_GROUPS_DEFAULTS : localGroups.config;
  const dialogGroupsAvailable = !deviceId || !!remoteGroups.config;
  const agents = useModelPickerAgents(
    route?.agentKind === 'cc' ? 'claude-code' : (route?.agentKind === 'codex' || route?.agentKind === 'pi' ? route.agentKind : 'codex'),
    modelCatalogKey((isAcpRoute ? undefined : route?.agentDeviceId) ?? deviceId, deviceId),
  );
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(false);
  // While a smart route is picking its source the draft is not final: confirmation waits, and
  // only the latest pick lands, and only if the draft was not changed meanwhile.
  const [picking, setPicking] = useState(false);
  const groupPicks = useRef(0);
  const routeSequence = useRef(0);
  const draftEdits = useRef(0);
  const edit: typeof setRoute = (value) => {
    draftEdits.current += 1;
    setRoute(value);
  };
  const pluginEngines = usePluginModelPickerEngines({
    enabled: true,
    allowRemote: request.allowRemote === true,
    hostDeviceId: deviceId,
    active: route,
    onSelect: (selection) => {
      edit({
        ...(selection.deviceId ? { agentDeviceId: selection.deviceId } : {}),
        agentKind: 'acp',
        providerId: selection.providerId,
        model: selection.modelId || PLUGIN_ENGINE_DEFAULT_MODEL,
        effort: selection.effort ?? '',
        fastMode: false,
      });
      setError(false);
      return true;
    },
  });
  const pickDialogGroup = async (selection: ModelGroupSelection, context?: MergedPickContext) => {
    const location = request.allowRemote ? undefined : { agentDeviceId: null };
    const routeContext = context && Object.keys(context).length > 0 ? context : undefined;
    const sequence = ++routeSequence.current;
    const edits = draftEdits.current;
    groupPicks.current += 1;
    setPicking(true);
    try {
      const resolved = deviceId
        ? await resolveDeviceModelGroup(deviceId, selection, routeContext, location)
        : await resolveModelGroup(selection, routeContext, location);
      if (sequence !== routeSequence.current || edits !== draftEdits.current) return false;
      if (resolved?.outcome !== 'routed') {
        setError(true);
        return false;
      }
      edit(routeFromModelGroup(resolved, selection.id));
      setError(false);
      return true;
    } finally {
      groupPicks.current -= 1;
      setPicking(groupPicks.current > 0);
    }
  };
  const lock = useRef(false);
  const answer = async (value: PluginModelPickerRoute | null) => {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError(false);
    try {
      const result = await onAnswer(value);
      if (!result.handled || !result.accepted) setError(true);
    } catch {
      setError(true);
    } finally {
      lock.current = false;
      setBusy(false);
    }
  };
  return (
    <ConfirmDialog
      open
      title={t('settings.ghosts.modelPicker.title', { name: request.ghostName })}
      confirmText={t('settings.ghosts.modelPicker.useConfiguration')}
      maxWidth={460}
      confirmDisabled={!route || picking}
      loading={busy}
      onConfirm={() => {
        if (groupPicks.current > 0) return;
        void answer(route ?? null);
      }}
      onCancel={() => {
        void answer(null);
      }}
      onOpenChange={(open) => {
        if (!open && !lock.current) void answer(null);
      }}
      content={
        <>
          <ModelRouteSelectorContent
            purpose="one-shot"
            sshRemote={!request.allowRemote}
            preferenceStore={preferenceStore}
            deviceId={deviceId}
            agentDeviceId={isAcpRoute ? undefined : route?.agentDeviceId}
            modelId={isAcpRoute ? '' : (route?.model ?? '')}
            currentProviderId={isAcpRoute ? null : (route?.providerId ?? null)}
            vendorKey={route?.agentKind === 'acp' ? undefined : route?.agentKind}
            effort={isAcpRoute ? ('' as Effort) : ((route?.effort ?? '') as Effort)}
            fastMode={isAcpRoute ? false : (route?.fastMode ?? false)}
            unifiedAgents={agents}
            pluginEngines={pluginEngines}
            readModelGroupDevices={deviceId ? remoteGroups.read : undefined}
            {...(dialogGroupsAvailable ? {
              modelGroups: {
                config: dialogGroupsConfig,
                active: route?.modelGroup && dialogGroupsConfig.routes.some((r) => r.id === route.modelGroup)
                  ? { type: 'route' as const, id: route.modelGroup }
                  : null,
                onSelect: (selection: ModelGroupSelection) => { void pickDialogGroup(selection); },
                // Same as the popover: the merged provider route picks the source, the draft keeps the route.
                onPickMerged: (selection: ModelGroupSelection, context: MergedPickContext) =>
                  pickDialogGroup(selection, context),
              },
            } : {})}
            onModelChange={() => false}
            onEffortChange={(effort) => {
              edit((r) => (r ? { ...r, effort } : r));
            }}
            onFastModeChange={(fastMode) => {
              edit((r) => (r ? { ...r, fastMode } : r));
            }}
            onUnifiedSelect={({ providerId, modelId, engine, effort, fast, agentDevice }) => {
              edit({
                ...(agentDevice?.deviceId ? { agentDeviceId: agentDevice.deviceId } : {}),
                providerId,
                model: modelId,
                agentKind: engine,
                effort: effort ?? '',
                fastMode: fast,
              });
              setError(false);
              return true;
            }}
          />
          {error && (
            <ErrorNotice className="mt-3" message={t('settings.ghosts.modelPicker.unavailable')} />
          )}
        </>
      }
    />
  );
}

export function PluginModelPickerHost({
  bootstrapCatalog = false,
}: { bootstrapCatalog?: boolean } = {}) {
  const [request, setRequest] = useState<PluginModelPickerPresentation>();
  const active = useRef<PluginModelPickerPresentation | undefined>(undefined);
  const dismissed = useRef(new Set<string>());
  useEffect(() => {
    if (!bootstrapCatalog || !request) return;
    // Detached windows do not mount App's catalog subscription. Use the same atomic reader here.
    const refresh = () => {
      void refreshLocalCatalogSnapshot();
    };
    refresh();
    const providers = window.electronAPI.maker.onProvidersChanged(refresh);
    const agents = window.electronAPI.maker.onAgentsChanged?.(refresh);
    return () => {
      providers();
      agents?.();
    };
  }, [bootstrapCatalog, request?.requestId]);
  useEffect(() => {
    const api = window.electronAPI.ghosts;
    const off = api.onModelPickerRequest?.((next) => {
      if (dismissed.current.has(next.requestId)) return;
      if (active.current) {
        if (active.current.requestId !== next.requestId) {
          const answer = next.remoteViewId
            ? api.answerRemoteModelPicker(next.remoteViewId, next.requestId, null)
            : api.resolveModelPicker(next.requestId, null);
          void answer.catch(() => {});
        }
        return;
      }
      active.current = next;
      setRequest(next);
    });
    const dismiss = api.onModelPickerDismissed?.(({ requestId }) => {
      dismissed.current.add(requestId);
      if (dismissed.current.size > 64)
        dismissed.current.delete(dismissed.current.values().next().value!);
      if (active.current?.requestId === requestId) active.current = undefined;
      setRequest((value) => (value?.requestId === requestId ? undefined : value));
    });
    return () => {
      off?.();
      dismiss?.();
    };
  }, []);
  return request ? (
    <PluginModelPickerPresentationView
      key={request.requestId}
      request={request}
      deviceId={request.deviceId}
      onAnswer={(route) =>
        request.remoteViewId
          ? window.electronAPI.ghosts.answerRemoteModelPicker(
              request.remoteViewId,
              request.requestId,
              route,
            )
          : window.electronAPI.ghosts.resolveModelPicker(request.requestId, route)
      }
    />
  ) : null;
}

function PluginModelPickerPresentationView(
  props: Parameters<typeof PluginModelPickerPopover>[0] & { deviceId?: string },
) {
  return props.request.pageAnchor ? (
    <PluginModelPickerPopover {...props} />
  ) : (
    <PluginModelPickerDialog {...props} />
  );
}
