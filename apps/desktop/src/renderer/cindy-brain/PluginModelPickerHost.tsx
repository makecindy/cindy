import { useEffect, useRef, useState } from 'react';
import { Check } from 'lucide-react';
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
import { cn } from '@/lib/utils';
import type { Effort } from '@/lib/userPreferences.types';
import type {
  PluginModelPickerRequest,
  PluginModelPickerPresentation,
  PluginModelPickerRoute,
} from '../../shared/pluginModelPicker';

/** Per-model choices on a merged provider row (effort, Fast) that the route applies to its pick. */
type MergedPickContext = { effort?: string; fastMode?: true | 'ultrafast'; taskEffort?: boolean };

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
  onAnswer(
    route: PluginModelPickerRoute | null,
    options?: { cleared?: true },
  ): Promise<{ handled: boolean; accepted: boolean }>;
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
  const draftEdits = useRef(0);
  const pendingDraftEdit = useRef<{ sequence: number; edits: number; promise: Promise<boolean> } | null>(null);
  const pickPopoverGroup = async (
    selection: ModelGroupSelection,
    context?: MergedPickContext,
  ): Promise<boolean> => {
    if (settled.current || lock.current) return false;
    const sequence = ++answerSequence.current;
    const edits = draftEdits.current;
    setError(false);
    const editOnly = context?.taskEffort !== undefined;
    const resolveContext = context
      ? {
          ...(context.effort ? { effort: context.effort } : {}),
          ...(context.fastMode ? { fastMode: context.fastMode } : {}),
          ...(context.taskEffort === true && context.effort ? { taskEffort: true as const } : {}),
        }
      : undefined;
    const run = (async (): Promise<boolean> => {
      let resolved: Awaited<ReturnType<typeof resolveModelGroup>> | null;
      try {
        resolved = await resolveModelGroup(
          selection,
          resolveContext && Object.keys(resolveContext).length > 0 ? resolveContext : undefined,
          request.allowRemote ? undefined : { agentDeviceId: null },
        );
      } catch {
        resolved = null;
      }
      if (settled.current || sequence !== answerSequence.current || edits !== draftEdits.current) return false;
      if (resolved?.outcome !== 'routed') {
        setError(true);
        return false;
      }
      const next = routeFromModelGroup(resolved, selection.id);
      update(next);
      if (editOnly) return true;
      return answer(next);
    })();
    if (editOnly) {
      const tracked = { sequence, edits, promise: run };
      pendingDraftEdit.current = tracked;
      void run.finally(() => {
        if (pendingDraftEdit.current === tracked) pendingDraftEdit.current = null;
      });
    } else {
      pendingDraftEdit.current = null;
    }
    return run;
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
  const answer = async (value: PluginModelPickerRoute | null, options?: { cleared?: true }) => {
    if (settled.current) return true;
    // Cancellation must reach Main even while a remote source is being checked.
    // Its reply supersedes the in-flight selection, whose late result cannot change this UI.
    const isCancel = value === null && !options?.cleared;
    if (lock.current && (!isCancel || lock.current === 'cancel')) return false;
    const sequence = ++answerSequence.current;
    lock.current = isCancel ? 'cancel' : 'selection';
    setError(false);
    try {
      const result = options?.cleared ? await onAnswer(null, options) : await onAnswer(value);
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
    pendingDraftEdit.current = null;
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
  const submitDraftOrCancel = () => {
    if (settled.current || lock.current) return;
    // Parameter edits apply on dismissal; an untouched picker returns cancellation.
    void answer(
      draft.current && JSON.stringify(draft.current) !== JSON.stringify(request.initial)
        ? draft.current
        : null,
    );
  };
  const close = () => {
    if (settled.current || lock.current) return;
    const closeSequence = answerSequence.current;
    const closeEdits = draftEdits.current;
    const inflight = pendingDraftEdit.current;
    if (!inflight || inflight.sequence !== closeSequence || inflight.edits !== closeEdits) {
      submitDraftOrCancel();
      return;
    }
    void (async () => {
      const applied = await inflight.promise;
      if (
        !applied ||
        settled.current ||
        lock.current ||
        answerSequence.current !== closeSequence ||
        draftEdits.current !== closeEdits + 1
      ) {
        return;
      }
      submitDraftOrCancel();
    })();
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
        {request.clearOption ? (
          <div className="border-b border-[var(--border-default)] p-1.5">
            <button
              type="button"
              onClick={() => {
                void answer(null, { cleared: true });
              }}
              className={cn(
                'flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-13 font-medium transition-colors',
                'hover:bg-[var(--surface-hover-soft)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
                request.clearOption.selected ? 'text-[var(--text-primary)]' : 'text-[var(--text-secondary)]',
              )}
            >
              <span className="truncate">{request.clearOption.label}</span>
              {request.clearOption.selected ? (
                <Check className="h-3.5 w-3.5 shrink-0 text-[var(--text-primary)]" aria-hidden="true" />
              ) : null}
            </button>
          </div>
        ) : null}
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
            onSelect: (selection) => pickPopoverGroup(selection),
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
  const [resolving, setResolving] = useState(false);
  const selectionSequence = useRef(0);
  const lock = useRef(false);
  const edit = (next: Parameters<typeof setRoute>[0]) => {
    if (lock.current) return false;
    ++selectionSequence.current;
    setResolving(false);
    setRoute(next);
    setError(false);
    return true;
  };
  const pluginEngines = usePluginModelPickerEngines({
    enabled: true,
    allowRemote: request.allowRemote === true,
    hostDeviceId: deviceId,
    active: route,
    onSelect: (selection) =>
      edit({
        ...(selection.deviceId ? { agentDeviceId: selection.deviceId } : {}),
        agentKind: 'acp',
        providerId: selection.providerId,
        model: selection.modelId || PLUGIN_ENGINE_DEFAULT_MODEL,
        effort: selection.effort ?? '',
        fastMode: false,
      }),
  });
  const pickDialogGroup = async (selection: ModelGroupSelection, context?: MergedPickContext): Promise<boolean> => {
    if (lock.current) return false;
    const sequence = ++selectionSequence.current;
    setResolving(true);
    setError(false);
    const location = request.allowRemote ? undefined : { agentDeviceId: null };
    const resolveContext = context
      ? {
          ...(context.effort ? { effort: context.effort } : {}),
          ...(context.fastMode ? { fastMode: context.fastMode } : {}),
          ...(context.taskEffort === true && context.effort ? { taskEffort: true as const } : {}),
        }
      : undefined;
    const routeContext = resolveContext && Object.keys(resolveContext).length > 0 ? resolveContext : undefined;
    let resolved: Awaited<ReturnType<typeof resolveModelGroup>> | null;
    try {
      resolved = deviceId
        ? await resolveDeviceModelGroup(deviceId, selection, routeContext, location)
        : await resolveModelGroup(selection, routeContext, location);
    } catch {
      resolved = null;
    }
    if (sequence !== selectionSequence.current) return false;
    if (resolved?.outcome !== 'routed') {
      setResolving(false);
      setError(true);
      return false;
    }
    return edit(routeFromModelGroup(resolved, selection.id));
  };
  const answer = async (value: PluginModelPickerRoute | null) => {
    if (lock.current) return;
    lock.current = true;
    ++selectionSequence.current;
    setResolving(false);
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
      confirmDisabled={!route || resolving}
      loading={busy}
      onConfirm={() => {
        if (route && !resolving) void answer(route);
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
                onSelect: (selection: ModelGroupSelection) => pickDialogGroup(selection),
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
            onUnifiedSelect={({ providerId, modelId, engine, effort, fast, agentDevice }) =>
              edit({
                ...(agentDevice?.deviceId ? { agentDeviceId: agentDevice.deviceId } : {}),
                providerId,
                model: modelId,
                agentKind: engine,
                effort: effort ?? '',
                fastMode: fast,
              })
            }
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
      onAnswer={(route, options) =>
        request.remoteViewId
          ? window.electronAPI.ghosts.answerRemoteModelPicker(
              request.remoteViewId,
              request.requestId,
              route,
            )
          : options?.cleared
            ? window.electronAPI.ghosts.resolveModelPicker(request.requestId, route, options)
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
