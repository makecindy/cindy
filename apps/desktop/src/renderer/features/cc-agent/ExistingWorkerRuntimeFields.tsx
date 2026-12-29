import { requiresFullAccessConfirmation } from '@cindy/maker-shared/permission-mode';
import { useMemo } from 'react';
import { TriangleAlert } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { ModelSelector } from '@/components/new-chat/ModelSelector';
import { PermissionSelector } from '@/components/new-chat/PermissionSelector';
import { Button } from '@/components/ui/button';
import { useOptionalAuthDeviceId } from '@/contexts/AuthContext';
import { useAgentCapabilities } from '@/hooks/useAgentCapabilities';
import { useSelectableDevices } from '@/hooks/useControllableDevices';
import { useModelRouteDevices } from '@/hooks/useModelRouteDevices';
import { usePickerPluginEngines } from '@/hooks/usePickerPluginEngines';
import { useModelGroups } from '@/features/model-groups/modelGroupsClient';
import { useDeviceModelGroups } from '@/features/model-groups/remoteModelGroups';
import { readSessionProviderGroup } from '@/features/provider-group/sessionProviderGroup';
import { getPermissionModeLabel } from '@/lib/permissionModeCycle';
import { extractIpcError, mapIpcErrorToI18nKey } from '@/utils/ipcError';
import { modelCatalogKey } from '../../../shared/controlledModelCatalog';
import { findModelGroupRoute, modelGroupRouteEffort } from '../../../shared/modelGroups';
import { isPluginEngineSelectable } from '../../../shared/pluginEngines';
import { resolvePluginEngineFastMode } from '@/lib/pluginEngineSelection';
import { orcaTeamEngineName } from './OrcaTeamEngineMark';
import {
  changeWorkerRouteTaskEffort, pendingWorkerRoute, pickWorkerMergedRoute,
  sameWorkerModelGroup, sameWorkerModelLocation, selectWorkerModelGroup,
  WorkerRuntimeContextConfirmationRequired, WorkerRuntimePartial, WorkerRuntimeUnavailable, workerRuntimeFeatures,
} from './existingWorkerRuntime';
import type { ExistingWorkerRuntimeState } from './useExistingWorkerRuntime';
import type { WorkerTeamExistingMember } from './workerTeamDraft';
import { useWorkerModelName } from './workerModelName';

const baseKey = 'orca.teamView.existingEdit';
const builtin = ['claude-code', 'codex', 'pi'] as const;

function Feedback({ value }: { value: ExistingWorkerRuntimeState['runtimeFeedback'] }) {
  const { t } = useTranslation();
  if (!value) return null;
  if ('result' in value) return <p role="status" className="text-12 text-[var(--text-secondary)]">
    {t(`${baseKey}.${value.result}`)}
  </p>;
  const error = value.error;
  const cause = error instanceof WorkerRuntimePartial ? error.cause : error;
  const code = extractIpcError(cause)?.code;
  const reason = cause instanceof WorkerRuntimeContextConfirmationRequired ? t(`${baseKey}.contextConfirmationRequired`)
    : cause instanceof WorkerRuntimeUnavailable ? t(`${baseKey}.${cause.reason}`)
    : cause instanceof Error && cause.message === '[CONFLICT]' ? t(`${baseKey}.identityConflict`)
    : code ? t(mapIpcErrorToI18nKey(cause, { fallback: 'orca.editWorker.saveFailed' })) : null;
  return <p role="alert" className="text-12 text-[var(--error-fg)]">
    {error instanceof WorkerRuntimePartial ? t(`${baseKey}.partial`) : reason ?? t('orca.editWorker.saveFailed')}
    {error instanceof WorkerRuntimePartial && reason ? ` · ${reason}` : null}
  </p>;
}

function RuntimeValues({ member, editor, leadDeviceId }: {
  member: WorkerTeamExistingMember;
  editor: ExistingWorkerRuntimeState;
  leadDeviceId?: string;
}) {
  const { t } = useTranslation();
  const effective = editor.loaded?.read.effective;
  const agent = effective?.agentKind ?? member.agent;
  const selected = effective ? {
    ...member, agent, modelGroupRouteName: editor.loaded?.read.binding?.routeName,
    modelId: effective.model, effort: effective.effort, providerId: effective.providerId ?? undefined,
    agentDeviceId: effective.agentDeviceId ?? undefined, executionDeviceId: editor.loaded?.target.deviceId,
  } : member;
  const model = useWorkerModelName(selected, effective ? undefined : leadDeviceId);
  return <p className="text-13 [overflow-wrap:anywhere]">
    {[
      agent && orcaTeamEngineName(agent, t('newChat.pluginEngines.genericName')),
      model,
      selected.effort && t(`effortLevels.${selected.effort}`, { defaultValue: selected.effort }),
    ].filter(Boolean).join(' · ') || '—'}
  </p>;
}

export function useWorkerRuntimeFields(member: WorkerTeamExistingMember | undefined, editor: ExistingWorkerRuntimeState, leadDeviceId?: string) {
  const loaded = editor.loaded;
  const taskDeviceId = loaded?.target.deviceId;
  const worker = loaded?.read.effective;
  const draft = editor.runtime;
  const modelName = useWorkerModelName(draft ? {
    agent: draft.agentKind, modelId: draft.model, providerId: draft.providerId ?? undefined,
    agentDeviceId: draft.agentDeviceId ?? undefined, executionDeviceId: taskDeviceId,
  } : member ?? {}, loaded ? undefined : leadDeviceId);
  const hostAgent = worker?.agentKind === 'acp' ? 'codex' : worker?.agentKind;
  const capabilities = useAgentCapabilities(hostAgent, taskDeviceId ?? undefined);
  const features = loaded ? workerRuntimeFeatures(loaded.target, capabilities.capabilities) : null;
  const localId = useOptionalAuthDeviceId();
  const routeDevices = useModelRouteDevices({
    controlledDeviceId: loaded ? taskDeviceId : undefined,
    leadAgentDeviceId: draft?.agentDeviceId ?? worker?.agentDeviceId ?? null,
    pendingAgentDeviceId: loaded?.read.pending?.agentDeviceId ?? null,
  });
  const catalogHostDeviceId = routeDevices.catalogHostDeviceId;
  const catalogDeviceId = modelCatalogKey(draft?.agentDeviceId ?? taskDeviceId ?? undefined, catalogHostDeviceId);
  const agentDevices = routeDevices.devices;
  const { devices: selectableDevices } = useSelectableDevices();
  const homeDeviceName = taskDeviceId ? selectableDevices.find(device => device.deviceId === taskDeviceId)?.name || undefined : undefined;
  const providerGroupSessionId = loaded && !loaded.read.pending ? loaded.target.sessionId : null;
  const readProviderGroup = useMemo(() => providerGroupSessionId
    ? () => readSessionProviderGroup(providerGroupSessionId, taskDeviceId ?? undefined)
    : undefined, [providerGroupSessionId, taskDeviceId]);
  const pluginPicker = usePickerPluginEngines({
    enabled: !!loaded && (features?.engine === true || worker?.agentKind === 'acp'),
    hostDeviceId: taskDeviceId,
    rememberedDeviceIds: [worker?.agentDeviceId, draft?.agentDeviceId],
  });
  const effectivePlugin = worker?.agentKind === 'acp' ? pluginPicker.findEngine(worker.providerId, worker.agentDeviceId) : null;
  const activePlugin = draft?.agentKind === 'acp' ? pluginPicker.findEngine(draft.providerId, draft.agentDeviceId) : null;
  const canReadGroups = loaded?.read.groupSupport === 'available';
  const localGroups = useModelGroups(canReadGroups && taskDeviceId === null);
  const remoteGroups = useDeviceModelGroups(canReadGroups ? taskDeviceId : null, canReadGroups);
  const groups = taskDeviceId ? remoteGroups.config : localGroups.config;
  const readModelGroupDevices = canReadGroups && taskDeviceId ? remoteGroups.read : undefined;
  const mode = loaded?.read.session.permissionMode ?? member?.permissionMode;
  const permissionModes = worker?.agentKind === 'acp' ? effectivePlugin?.permissionModes : capabilities.capabilities?.permissionModes;
  const modelLoading = editor.loading || (!!loaded && (capabilities.loading
    || (draft?.agentKind === 'acp' && !pluginPicker.isDeviceSettled?.(draft.agentDeviceId))));
  const permissionLoading = editor.loading || (!!loaded && (capabilities.loading
    || (worker?.agentKind === 'acp' && !pluginPicker.isDeviceSettled?.(worker.agentDeviceId))));
  const capabilitiesFailed = !!loaded && (!!capabilities.error || (!capabilities.loading && !capabilities.capabilities));
  const permissionEditable = !!loaded && !permissionLoading && !capabilitiesFailed
    && !!mode && !!editor.permission && !!permissionModes?.length;
  const modelEditable = !!loaded && !modelLoading && !capabilitiesFailed && !!draft && !!features
    && loaded.read.intentKnown && (!loaded.read.pending || features.engine)
    && (!worker?.group || canReadGroups)
    && (draft.agentKind !== 'acp' || (!!activePlugin && isPluginEngineSelectable(activePlugin) && features.cas));
  const unavailable = editor.loadError instanceof WorkerRuntimeUnavailable ? editor.loadError.reason : 'loadFailed';
  const readOnlyReason = editor.loadError ? unavailable : capabilitiesFailed ? 'loadFailed' : 'unsupported';
  const modelReadOnlyReason = loaded && (!loaded.read.intentKnown || (worker?.group && loaded.read.groupSupport === 'loadFailed'))
    ? 'loadFailed' : readOnlyReason;
  const displayAgent = draft?.agentKind === 'acp' ? 'codex' : draft?.agentKind ?? 'codex';
  const vendorKey: 'cc' | 'codex' | 'pi' = displayAgent === 'claude-code' ? 'cc' : displayAgent;
  const permissionAgent = worker?.agentKind ?? member?.agent ?? 'codex';
  return {
    loaded, taskDeviceId, worker, draft, modelName, features, localId, catalogDeviceId, catalogHostDeviceId, agentDevices,
    homeDeviceName, readProviderGroup, readModelGroupDevices,
    pluginPicker, activePlugin, canReadGroups, groups, mode, permissionModes, permissionEditable,
    modelEditable, modelLoading, permissionLoading, modelReadOnlyReason, readOnlyReason, displayAgent, vendorKey, permissionAgent,
  };
}

export function ExistingWorkerRuntimeFields({ member, editor, blocked, leadDeviceId, controls }: {
  member: WorkerTeamExistingMember;
  editor: ExistingWorkerRuntimeState;
  blocked: boolean;
  leadDeviceId?: string;
  controls: ReturnType<typeof useWorkerRuntimeFields>;
}) {
  const { t } = useTranslation();
  const {
    loaded, taskDeviceId, worker, draft, modelName, features, localId, catalogDeviceId, catalogHostDeviceId, agentDevices,
    homeDeviceName, readProviderGroup, readModelGroupDevices,
    pluginPicker, activePlugin, canReadGroups, groups, mode, permissionModes, permissionEditable,
    modelEditable, modelLoading, permissionLoading, modelReadOnlyReason, readOnlyReason, displayAgent, vendorKey, permissionAgent,
  } = controls;
  const fallbackMode = mode ? getPermissionModeLabel(t, mode, permissionModes ?? [], permissionAgent) : '—';
  const selectedRoute = draft?.group && groups ? findModelGroupRoute(groups, draft.group) : null;
  const shownEffort = draft?.group
    ? draft.routeTaskEffort ?? (selectedRoute ? modelGroupRouteEffort(selectedRoute) : null) ?? draft.effort ?? ''
    : draft?.effort ?? '';
  const runtimeBaseline = loaded ? loaded.read.pending ?? loaded.read.effective : null;
  const pending = loaded?.read.pending;
  const pendingRoute = pendingWorkerRoute(loaded?.read, groups);
  const draftBinding = pendingRoute && draft && sameWorkerModelGroup(draft.group, pendingRoute.binding.selection)
    ? { ...pendingRoute.binding, deferredEffort: draft.routeTaskEffort ?? undefined } : undefined;
  const pendingModelName = useWorkerModelName(pending ? {
    agent: pending.agentKind, modelId: pendingRoute ? pendingRoute.model : pending.model,
    providerId: pending.providerId ?? undefined,
    agentDeviceId: pending.agentDeviceId ?? undefined, executionDeviceId: taskDeviceId,
    modelGroupRouteName: pending.group ? loaded?.read.binding?.routeName : undefined,
  } : {});
  const modelNote = modelLoading ? 'loading' : modelReadOnlyReason;
  const permissionNote = permissionLoading ? 'loading' : readOnlyReason;
  const sharedNote = !modelEditable && !permissionEditable && modelNote === permissionNote;

  return (
    <>
      <section data-existing-runtime tabIndex={editor.runtimeDirty ? -1 : undefined} className="grid gap-2.5" aria-label={t(`${baseKey}.runtime`)}>
        <h3 className="text-13 font-medium">{t(`${baseKey}.runtime`)}</h3>
        {loaded?.read.pending && <p role="status" className="text-12 text-[var(--text-secondary)]">
          {[t(`${baseKey}.deferred`), pendingModelName].filter(Boolean).join(' · ')}
        </p>}
        {modelEditable && draft && features ? <>
          <ModelSelector
            purpose="task-config" unifiedPanel triggerVariant="field" popoverSide="bottom"
            disabled={blocked} recordRecentUsage={false}
            resolvedTriggerSource={modelName ? { modelName } : undefined}
            ariaContext={t('orca.teamView.engineAndModel')}
            unifiedAgents={features.engine ? builtin : [displayAgent]}
            vendorKey={vendorKey} deviceId={catalogDeviceId}
            modelId={draft.model} currentProviderId={draft.providerId}
            currentSelection={draftBinding && worker && worker.agentKind !== 'acp'
              ? { ...worker, agentKind: worker.agentKind } : undefined}
            effort={shownEffort} fastMode={draft.fastMode}
            agentDevice={draft.agentDeviceId ? {
              deviceId: draft.agentDeviceId,
              name: agentDevices?.find(device => device.deviceId === draft.agentDeviceId)?.name ?? null,
            } : null}
            remoteAgent={features.relocate && agentDevices && (agentDevices.length > 0 || !!draft.agentDeviceId) ? {
              devices: agentDevices,
              selectedDeviceId: draft.agentDeviceId,
              catalogHostDeviceId,
              ...(taskDeviceId ? { homeDeviceId: taskDeviceId } : {}),
              ...(homeDeviceName ? { homeDeviceName } : {}),
              selfDeviceId: localId,
              ...(readProviderGroup ? { readProviderGroup } : {}),
            } : undefined}
            readModelGroupDevices={readModelGroupDevices}
            onModelChange={model => editor.changeRuntime({ ...draft, model, group: null, routeTaskEffort: null })}
            onEffortChange={effort => editor.changeRuntime(changeWorkerRouteTaskEffort(draft, effort))}
            onFastModeChange={fastMode => editor.changeRuntime({ ...draft, fastMode })}
            onUnifiedSelect={choice => {
              const agentKind = choice.engine === 'cc' ? 'claude-code' : choice.engine;
              const agentDeviceId = choice.agentDevice === undefined ? draft.agentDeviceId : choice.agentDevice?.deviceId ?? null;
              if ((!features.engine && agentKind !== worker?.agentKind)
                || (!features.relocate && agentDeviceId !== worker?.agentDeviceId)) return false;
              editor.changeRuntime({
                ...draft, agentKind, providerId: choice.providerId, model: choice.modelId, agentDeviceId,
                effort: choice.effort ?? null, fastMode: choice.fast, group: null, routeTaskEffort: null,
              });
              return true;
            }}
            modelGroups={canReadGroups && groups ? {
              config: groups, active: draft.group,
              managedMeta: draftBinding,
              taskEffort: {
                value: draft.routeTaskEffort,
                onChange: effort => editor.changeRuntime(changeWorkerRouteTaskEffort(draft, effort)),
              },
              onSelect: group => editor.changeRuntime(selectWorkerModelGroup(draft, group, runtimeBaseline)),
              onPickMerged: (group, context) => editor.changeRuntime(pickWorkerMergedRoute(draft, group, context, runtimeBaseline)),
              onDetach: () => { editor.changeRuntime({ ...draft, group: null, routeTaskEffort: null }); return Promise.resolve(true); },
            } : undefined}
            pluginEngines={features.engine ? {
              engines: pluginPicker.engines.filter(engine => (!engine.deviceId || features.relocate
                || engine.deviceId === worker?.agentDeviceId) && isPluginEngineSelectable(engine)),
              speedConfigurable: true,
              active: activePlugin && { providerId: draft.providerId!, modelId: draft.model,
                ...(draft.fastMode ? { fastMode: draft.fastMode } : {}),
                ...(draft.agentDeviceId ? { deviceId: draft.agentDeviceId } : {}) },
              onSelect: selection => {
                editor.changeRuntime({
                  agentKind: 'acp', agentDeviceId: selection.deviceId ?? null, providerId: selection.providerId,
                  model: selection.modelId, effort: selection.effort ?? null,
                  fastMode: selection.fastMode ?? false, group: null, routeTaskEffort: null,
                });
              },
              ...(activePlugin ? { onSelectSpeed: fastMode => editor.changeRuntime({ ...draft, fastMode }) } : {}),
              readCatalogue: pluginPicker.readCatalogue,
            } : undefined}
            pluginEngineSession={activePlugin && draft.providerId ? {
              engine: activePlugin, engineName: activePlugin.name, providerId: draft.providerId,
              agentDeviceId: draft.agentDeviceId, modelId: draft.model, effort: draft.effort,
              fastMode: draft.fastMode, speedConfigurable: true,
              onSelectModel: (model, effort, fastMode) => editor.changeRuntime({
                ...draft, model, effort: effort ?? draft.effort,
                fastMode: resolvePluginEngineFastMode(activePlugin, model, fastMode ?? draft.fastMode),
                group: null, routeTaskEffort: null,
              }),
              onSelectSpeed: fastMode => editor.changeRuntime({ ...draft, fastMode }),
              onSelectEffort: effort => editor.changeRuntime({
                ...draft, effort, fastMode: resolvePluginEngineFastMode(activePlugin, draft.model, draft.fastMode),
              }),
              readCatalogue: pluginPicker.readCatalogue,
            } : undefined}
          />
          {features.engine && runtimeBaseline && !sameWorkerModelLocation(runtimeBaseline, draft)
            && <p className="text-12 text-[var(--text-secondary)]">{t(`${baseKey}.engineHint`)}</p>}
        </> : <>
          <RuntimeValues member={member} editor={editor} leadDeviceId={leadDeviceId} />
          <p tabIndex={editor.runtimeDirty ? -1 : undefined} className="text-12 text-[var(--text-secondary)]" role={modelLoading ? 'status' : undefined}>
            {t(`${baseKey}.${modelNote}`)}
          </p>
          {(editor.loadError || modelNote === 'loadFailed') && <div>
            <Button type="button" size="sm" variant="secondary" disabled={blocked} onClick={editor.retryLoad}>{t('commonUi.retry')}</Button>
          </div>}
        </>}
        <Feedback value={editor.runtimeFeedback} />
      </section>
      <section data-existing-permission tabIndex={editor.permissionDirty ? -1 : undefined} className="grid gap-2.5 border-t border-[var(--border-default)] pt-4" aria-label={t('orca.createWorker.permissionLabel')}>
        <h3 className="text-13 font-medium">{t('orca.createWorker.permissionLabel')}</h3>
        {permissionEditable && editor.permission ? <>
          <div data-testid="worker-permission-mode" className="grid min-w-0"><PermissionSelector triggerVariant="field" dense ariaContext={t('orca.createWorker.permissionLabel')}
            permissionMode={editor.permission} onPermissionModeChange={editor.changePermission}
            deviceId={taskDeviceId ?? undefined}
            vendorKey={permissionAgent === 'claude-code' ? 'cc' : permissionAgent === 'pi' ? 'pi' : 'codex'}
            pluginEngineModes={permissionAgent === 'acp' ? permissionModes : undefined}
            disabled={blocked}
          /></div>
          {loaded && requiresFullAccessConfirmation(loaded.read.session.permissionMode, editor.permission) && (
            <p className="flex items-start gap-1.5 text-12 text-[var(--text-secondary)]">
              <TriangleAlert size={14} className="mt-0.5 shrink-0 text-[var(--warning-fg)]" aria-hidden />
              {t('orca.teamView.existingEdit.fullAccessInlineHint')}
            </p>
          )}
        </> : <>
          <p className="text-13">{fallbackMode}</p>
          {!sharedNote && <p tabIndex={editor.permissionDirty ? -1 : undefined} className="text-12 text-[var(--text-secondary)]">
            {t(`${baseKey}.${permissionNote}`)}
          </p>}
        </>}
        <Feedback value={editor.permissionFeedback} />
      </section>
    </>
  );
}
