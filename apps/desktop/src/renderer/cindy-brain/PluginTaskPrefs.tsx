import { ErrorNotice } from '@/components/ui/error-notice';
/**
 * Plugin "Model & tasks" preferences: the plugin's single model field (used by
 * Cindy quick answers and by the tasks the plugin creates) plus the task
 * permission and working-directory rows. Reuses the ordinary model/permission
 * controls; persistence stays in ghost-errand-prefs.json via ghosts:errand-prefs.
 * Plugins that create tasks list the same sources as an ordinary task, including
 * other computers and shares; the chosen run location is saved with the model.
 */

import { useCallback, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Bot, FolderOpen, X } from 'lucide-react';

import type { PluginTaskPreferences } from '@cindy/device-link';
import { Button } from '@/components/ui/button';
import { useModelPickerAgents } from '@/hooks/useAvailableAgents';
import { useModelRouteDevices } from '@/hooks/useModelRouteDevices';
import { usePluginModelPickerEngines } from '@/hooks/usePluginModelPickerEngines';
import { PLUGIN_ENGINE_DEFAULT_MODEL } from '@/lib/pluginEngineSelection';
import { extractIpcError } from '@/utils/ipcError';
import { cn } from '@/lib/utils';
import { ModelSelector } from '@/components/new-chat/ModelSelector';
import { MODEL_FIELD_MIN_WIDTH_CLASS } from '@/components/new-chat/modelFieldWidth';
import { previewModelGroup, useModelGroups } from '@/features/model-groups/modelGroupsClient';
import { resolveDeviceModelGroup, useDeviceModelGroups } from '@/features/model-groups/remoteModelGroups';
import { PermissionSelector } from '@/components/new-chat/PermissionSelector';
import { MODEL_GROUPS_DEFAULTS, type ModelGroupSelection } from '../../shared/modelGroups';
import { getEffortForModel, getFastModeForModel } from '@/state/newMakerDraft';
import type { Effort } from '@/lib/userPreferences.types';
import { modelCatalogKey } from '../../shared/controlledModelCatalog';
import type { GhostErrandPermissionMode } from '../../shared/ghost.js';
import { isPluginTaskPermissionMode, PLUGIN_TASK_PERMISSION_MODES } from '../../shared/pluginTasks.js';

/** Values accepted by the ordinary model picker and Host configuration. */
const TASK_EFFORTS = new Set(['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);

interface TaskConfig {
  agentKind?: 'cc' | 'codex' | 'pi' | 'acp';
  model?: string;
  effort?: string;
  fastMode?: boolean | 'ultrafast';
  providerId?: string;
  /** A remote location, or null for an explicit choice of the plugin's computer. */
  agentDeviceId?: string | null;
  modelGroup?: string;
  permissionMode?: GhostErrandPermissionMode;
  workingDir?: string;
}

export function PluginTaskPrefs({
  ghostId,
  appearance = 'settings',
  legacyDefault = false,
  showTaskRows = true,
  remote,
  disabled = false,
}: {
  ghostId: string;
  /** Plugin detail aligns the card with the shared Plugin surface. */
  appearance?: 'settings' | 'plugin';
  /** Old errand-only plugins retain their original default until the user chooses a mode. */
  legacyDefault?: boolean;
  /** Plugins that cannot create tasks (quick answers only) show just the model row. */
  showTaskRows?: boolean;
  remote?: {
    deviceId: string;
    value: PluginTaskPreferences;
    auxiliaryModelLabel: string | null;
    onChange(config: TaskConfig): Promise<PluginTaskPreferences>;
  };
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  const [initial] = useState(() =>
    remote
      ? { config: {}, auxiliaryModelLabel: null }
      : window.electronAPI.ghosts.errandPrefsSync(ghostId),
  );
  const [localConfig, setConfig] = useState<TaskConfig>(() => (initial.config ?? {}) as TaskConfig);
  const config = remote ? (remote.value.config as TaskConfig) : localConfig;
  const auxiliaryModelLabel = remote
    ? remote.auxiliaryModelLabel
    : (initial.auxiliaryModelLabel ?? null);
  const saveLock = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const save = useCallback(
    async (next: TaskConfig) => {
      if (disabled || saveLock.current) return false;
      saveLock.current = true;
      const prev = config;
      setError(null);
      setSaving(true);
      setConfig(next);
      try {
        const result = await (remote
          ? remote.onChange(next)
          : window.electronAPI.ghosts.setErrandConfig(ghostId, next as Record<string, unknown>));
        setConfig((result.config ?? {}) as TaskConfig);
        return true;
      } catch (cause) {
        setConfig(prev);
        setError(extractIpcError(cause)?.message || t('settings.ghosts.errors.generic'));
        return false;
      } finally {
        saveLock.current = false;
        setSaving(false);
      }
    },
    [config, ghostId, remote, disabled, t],
  );

  // Explicit model = the complete saved combination. Without one the plugin follows
  // the system auxiliary model (quick answers) and the originating task (new tasks).
  const customized = [
    config.agentKind,
    config.model,
    config.providerId,
    config.effort,
    config.fastMode,
    config.modelGroup,
  ].some((value) => value !== undefined);
  const localGroups = useModelGroups(!remote);
  const remoteGroups = useDeviceModelGroups(remote?.deviceId ?? null, !!remote);
  const groupsConfig = remote ? remoteGroups.config ?? MODEL_GROUPS_DEFAULTS : localGroups.config;
  const groupsAvailable = !remote || !!remoteGroups.config;
  const lastUnifiedTaskRef = useRef<TaskConfig | null>(null);
  const selectPluginModelGroup = async (selection: ModelGroupSelection) => {
    const preview = remote
      ? await resolveDeviceModelGroup(remote.deviceId, selection, undefined, showTaskRows ? undefined : { agentDeviceId: null })
      : await previewModelGroup(selection);
    if (preview?.outcome !== 'routed' || (!showTaskRows && preview.route.agentKind === 'acp')) return;
    const isAcp = preview.route.agentKind === 'acp';
    await save({
      ...config,
      agentKind: preview.route.agentKind,
      providerId: preview.route.providerId,
      model: isAcp ? (preview.route.model || PLUGIN_ENGINE_DEFAULT_MODEL) : preview.route.model,
      agentDeviceId: showTaskRows ? (preview.route.agentDeviceId ?? null) : null,
      effort: TASK_EFFORTS.has(preview.route.effort ?? '') ? preview.route.effort : undefined,
      fastMode: isAcp ? false : (preview.route.fastMode ?? false),
      modelGroup: selection.id,
    });
  };
  const vendor = config.agentKind;
  const isAcpVendor = vendor === 'acp';
  const builtinVendor = isAcpVendor ? undefined : vendor;
  const agentDeviceId = config.agentDeviceId ?? null;
  // Same candidates as an ordinary task on this plugin's computer. Quick-answer-only
  // plugins stay local (one-shot requests cannot run elsewhere); an older controlled
  // Host that does not save a location keeps its own models only.
  const remoteRoutesSupported = showTaskRows && (!remote || remote.value.remoteRoutes === true);
  const routeDevices = useModelRouteDevices({
    controlledDeviceId: remote ? remote.deviceId : null,
    leadAgentDeviceId: isAcpVendor ? null : agentDeviceId,
  });
  const pickerAgents = useModelPickerAgents(
    builtinVendor === 'cc' ? 'claude-code' : (builtinVendor ?? 'codex'),
    (isAcpVendor ? null : agentDeviceId) ?? remote?.deviceId,
  );
  const pluginEngines = usePluginModelPickerEngines({
    enabled: showTaskRows,
    allowRemote: remoteRoutesSupported,
    hostDeviceId: remote?.deviceId,
    active: config,
    onSelect: (selection) => {
      const next: TaskConfig = {
        ...config,
        agentKind: 'acp',
        providerId: selection.providerId,
        model: selection.modelId || PLUGIN_ENGINE_DEFAULT_MODEL,
        agentDeviceId: selection.deviceId ?? null,
        effort: TASK_EFFORTS.has(selection.effort ?? '') ? selection.effort : undefined,
        fastMode: false,
        modelGroup: undefined,
      };
      lastUnifiedTaskRef.current = next;
      return save(next);
    },
  });
  const agentDeviceName = agentDeviceId
    ? (routeDevices.devices?.find((device) => device.deviceId === agentDeviceId)?.name ?? null)
    : null;
  const remoteAgent =
    remoteRoutesSupported && routeDevices.devices
      ? {
          devices: routeDevices.devices,
          selectedDeviceId: agentDeviceId,
          ...(remote ? { homeDeviceId: remote.deviceId } : {}),
          ...(routeDevices.catalogHostDeviceId
            ? { catalogHostDeviceId: routeDevices.catalogHostDeviceId }
            : {}),
        }
      : undefined;
  const modelSource = !showTaskRows
    ? { localOnlyReason: 'one-shot-local-request' as const }
    : { remoteAgent };
  // The field resolves the saved model on its route's own catalog (another computer or a share),
  // keyed relative to the plugin's computer like the panel; otherwise a saved remote model reads
  // "model info unavailable". Without route choices it stays on the plugin computer's catalog.
  const triggerCatalogDeviceId = remoteAgent
    ? modelCatalogKey(agentDeviceId ?? remote?.deviceId, remoteAgent.catalogHostDeviceId)
    : remote?.deviceId;
  const shownModel = config.model ?? '';
  // Local model memory belongs to this computer's catalog; a remote row shows its saved values.
  const localMemory = !remote && !agentDeviceId;
  const shownEffort = (config.effort ??
    (localMemory ? (getEffortForModel(shownModel) ?? 'high') : '')) as Effort;
  const shownFast = config.fastMode ?? (localMemory ? getFastModeForModel(shownModel) : false);
  const permissionMode =
    config.permissionMode ??
    (remote
      ? (remote.value.defaultPermissionMode as TaskConfig['permissionMode'])
      : legacyDefault
        ? 'plan'
        : 'ask') ??
    'ask';
  const restoreModel = (): Promise<boolean> =>
    save({ permissionMode: config.permissionMode, workingDir: config.workingDir });
  const followLabel = auxiliaryModelLabel
    ? t('settings.ghosts.detail.errandPrefs.followAuxiliary', { model: auxiliaryModelLabel })
    : t('settings.ghosts.detail.errandPrefs.followAuxiliaryUnset');

  const pickWorkingDir = async (): Promise<void> => {
    const result = await window.electronAPI.showOpenDirectoryDialog();
    if (!result.canceled && result.path) {
      await save({ ...config, workingDir: result.path });
    }
  };

  const textCls = appearance === 'plugin' ? 'text-13 leading-5' : 'text-12 leading-4';
  // Label column keeps its own width: a full-width field trigger must never
  // squeeze the label to zero and cover it (its title tooltip then appeared over
  // the label text). Controls are at least 200px (MODEL_FIELD_MIN_WIDTH_CLASS);
  // when the label and a 200px control no longer fit, the control drops under the label.
  const row = (key: string, control: ReactNode): ReactNode => (
    <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2" data-plugin-task-row={key}>
      <span className={cn('w-24 shrink-0 text-[var(--text-secondary)]', textCls)}>
        {t(`settings.ghosts.detail.errandPrefs.${key}`)}
      </span>
      <div className={cn('flex flex-[1_1_200px] items-center gap-2', MODEL_FIELD_MIN_WIDTH_CLASS)}>{control}</div>
    </div>
  );

  return (
    <fieldset
      disabled={saving || disabled}
      className={cn(
        'ghost-errand-prefs min-w-0 max-w-full flex flex-col gap-3 rounded-xl border px-5 py-4',
        appearance === 'plugin'
          ? 'border-[color-mix(in_srgb,var(--border-default)_72%,transparent)] bg-[color-mix(in_srgb,var(--surface-elevated)_82%,var(--surface))]'
          : 'border-[var(--settings-theme-card-border)] bg-[var(--settings-theme-card-bg)]',
      )}
    >
      <div className="flex flex-col gap-1">
        <div className="flex items-center gap-2">
          <Bot size={14} className="text-[var(--text-tertiary)]" />
          <p
            className={cn(
              'font-medium text-[var(--text-primary)]',
              appearance === 'plugin' ? 'text-14 leading-[1.571]' : 'text-13',
            )}
          >
            {t('settings.ghosts.detail.errandPrefs.title')}
          </p>
        </div>
        <p className={cn('text-[var(--text-tertiary)]', textCls)}>
          {t(`settings.ghosts.detail.errandPrefs.${showTaskRows ? 'desc' : 'descModelOnly'}`)}
        </p>
      </div>

      {row(
        'model',
        <>
          <div className="min-w-0 flex-1">
            <ModelSelector
              // 只有快问快答的插件：一次性请求不拉起引擎，也不读推理强度与速度，只选模型(与辅助模型一致)。
              purpose={showTaskRows ? 'task-config' : 'model-only'}
              {...(showTaskRows ? {} : { configurationEnabled: false })}
              {...modelSource}
              {...(triggerCatalogDeviceId ? { deviceId: triggerCatalogDeviceId } : {})}
              agentDevice={!isAcpVendor && agentDeviceId ? { deviceId: agentDeviceId, name: agentDeviceName } : undefined}
              disabled={saving || disabled}
              unifiedAgents={pickerAgents}
              pluginEngines={pluginEngines}
              readModelGroupDevices={remote ? remoteGroups.read : undefined}
              {...(groupsAvailable ? {
                modelGroups: {
                  config: groupsConfig,
                  active: config.modelGroup && groupsConfig.routes.some((r) => r.id === config.modelGroup)
                    ? { type: 'route' as const, id: config.modelGroup }
                    : null,
                  onSelect: (selection: ModelGroupSelection) => { void selectPluginModelGroup(selection); },
                  onAttach: (selection: ModelGroupSelection) => {
                    const last = lastUnifiedTaskRef.current;
                    lastUnifiedTaskRef.current = null;
                    if (last) void save({ ...last, modelGroup: selection.id });
                  },
                  ...(remote ? {} : { onManage: () => { window.location.hash = '#/settings?tab=model-groups'; } }),
                },
              } : {})}
              onUnifiedSelect={({ engine, providerId, modelId, effort, fast, agentDevice }) => {
                const next: TaskConfig = {
                  ...config,
                  agentKind: engine,
                  providerId,
                  model: modelId,
                  // The row's computer is part of the choice; a local row clears the location.
                  agentDeviceId: agentDevice?.deviceId ?? null,
                  effort: TASK_EFFORTS.has(effort ?? '') ? effort : undefined,
                  fastMode: fast,
                  modelGroup: undefined,
                };
                lastUnifiedTaskRef.current = next;
                return save(next);
              }}
              modelId={isAcpVendor ? '' : shownModel}
              effort={isAcpVendor ? ('' as Effort) : shownEffort}
              fastMode={isAcpVendor ? false : shownFast}
              vendorKey={builtinVendor}
              currentProviderId={isAcpVendor ? null : (config.providerId ?? null)}
              triggerVariant="field"
              popoverSide="bottom"
              dense={appearance !== 'plugin'}
              ariaContext={t('settings.ghosts.detail.errandPrefs.model')}
              // 首行「跟随系统辅助模型」就是恢复默认的入口(§1.2)，不再另放「恢复默认模型」按钮。
              fallbackOption={{
                active: !customized,
                label: followLabel,
                badge: t('newChat.modelSelector.follow.badgeFollow'),
                onSelect: () => (customized ? restoreModel() : undefined),
              }}
              onModelChange={(modelId) => {
                // 选模型即整组钉住(agent 一起钉);未选过时没有可钉的 agent,交给统一面板。
                if (!builtinVendor) return false;
                return save({
                  ...config,
                  agentKind: builtinVendor,
                  model: modelId,
                  effort: undefined,
                  fastMode: false,
                });
              }}
              onEffortChange={(effort) => {
                if (!customized || !TASK_EFFORTS.has(effort)) return;
                return save({ ...config, effort, fastMode: isAcpVendor ? false : shownFast });
              }}
              onFastModeChange={(enabled) => {
                if (!customized || isAcpVendor) return false;
                return save({ ...config, fastMode: enabled });
              }}
              onProviderChange={(providerId, modelId, reconciledEffort, reconciledFast) => {
                if (!builtinVendor) return false;
                return save({
                  ...config,
                  agentKind: builtinVendor,
                  model: modelId ?? config.model,
                  effort: TASK_EFFORTS.has(reconciledEffort ?? '') ? reconciledEffort : undefined,
                  providerId: providerId ?? undefined,
                  fastMode: reconciledFast ?? false,
                });
              }}
            />
          </div>
        </>,
      )}

      {agentDeviceId ? (
        // Quick answers are one-shot requests from this computer; they cannot follow a remote model.
        <p className="text-12 leading-[1.667] text-[var(--text-tertiary)]">
          {t('settings.ghosts.detail.errandPrefs.remoteQuickAnswerHint')}
        </p>
      ) : null}

      {showTaskRows
        ? row(
            'permission',
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <PermissionSelector
                disabled={saving || disabled}
                permissionMode={permissionMode}
                fallbackModeLabel={
                  permissionMode === 'plan'
                    ? t('settings.ghosts.detail.errandPrefs.legacyPermission')
                    : permissionMode === 'acceptEdits'
                      ? t('newChat.permissionSelector.modes.claude-code.acceptEdits.label')
                      : undefined
                }
                vendorKey={builtinVendor}
                triggerVariant="field"
                ariaContext={t('settings.ghosts.detail.errandPrefs.permission')}
                allowedModes={PLUGIN_TASK_PERMISSION_MODES.filter(
                  (mode) => !remote || remote.value.permissionModes.includes(mode),
                )}
                onPermissionModeChange={(mode) => {
                  if (!isPluginTaskPermissionMode(mode)) return;
                  save({
                    ...config,
                    permissionMode: mode,
                  });
                }}
              />
              {legacyDefault && config.permissionMode === undefined ? (
                <p className="text-12 leading-4 text-[var(--text-tertiary)]">
                  {t('settings.ghosts.detail.errandPrefs.legacyPermissionHint')}
                </p>
              ) : null}
            </div>,
          )
        : null}

      {showTaskRows ? (
        remote ? (
          <p className="text-12 leading-5 text-[var(--text-tertiary)]">
            {t('settings.ghosts.remote.taskWorkdirBoundary')}
          </p>
        ) : (
          row(
            'workdir',
            <>
              <span
                className={cn('min-w-0 flex-1 truncate text-[var(--text-tertiary)]', textCls)}
                title={config.workingDir}
              >
                {config.workingDir ?? t('settings.ghosts.detail.errandPrefs.workdirDefault')}
              </span>
              {config.workingDir ? (
                <button
                  type="button"
                  onClick={() => save({ ...config, workingDir: undefined })}
                  aria-label={t('settings.ghosts.detail.errandPrefs.workdirClear')}
                  className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-[var(--text-tertiary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-secondary)]"
                >
                  <X size={13} />
                </button>
              ) : null}
              <Button
                variant="secondary"
                size="md"
                compact
                type="button"
                onClick={() => void pickWorkingDir()}
                className="shrink-0"
              >
                <FolderOpen size={13} />
                {t('settings.ghosts.detail.errandPrefs.workdirPick')}
              </Button>
            </>,
          )
        )
      ) : null}

      {error ? <ErrorNotice role="alert" message={error} /> : null}
    </fieldset>
  );
}
