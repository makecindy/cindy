import { ErrorNotice } from '@/components/ui/error-notice';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useModelGroups } from '@/features/model-groups/modelGroupsClient';
import type { ModelGroupSelection } from '../../../../shared/modelGroups';
import * as Dialog from '@radix-ui/react-dialog';
import { CalendarClock, ChevronDown, FolderOpen, Info, Maximize2, Minimize2, Play, Sparkles, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { SegmentedControl } from '@/components/ui/segmented-control';
import {
  DEFAULT_SCHEDULE_WEBHOOK_PRESET,
  resolveScheduleWebhookFormat,
  scheduleWebhookPreset,
  type ScheduleWebhookPresetId,
} from '@cindy/maker-scheduler/webhook-formats';
import { PreRunPluginFields } from './PreRunPluginFields';
import { PROJECT_AUTOMATION_REL_SEGMENTS } from '../../../../shared/projectAutomationPaths';
import { teammateFolderOfProjectPath } from '@cindy/maker-shared/teammate-project';
import { cn } from '@/lib/utils';
import { toast } from '@/lib/toast';
import * as sessionService from '@/lib/sessionService';
import { extractIpcError } from '@/utils/ipcError';
import { parseAgentErrorCode } from '@cindy/maker-shared/error-redaction';
import { Tip } from '@/components/ui/tooltip';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { FormField } from '@/components/ui/form-field';
import { Input } from '@/components/ui/input';
import { useAgentCapabilities } from '@/hooks/useAgentCapabilities';
import { useAvailableAgents } from '@/hooks/useAvailableAgents';
import { useModelVisibilityVersion } from '@/state/modelVisibilityPrefs';
import { useProviders } from '@/hooks/useProviders';
import { useDeviceProviders } from '@/hooks/useDeviceProviders';
import {
  effectiveSourceIdForModel,
  getModel,
  sessionModelSupportsFastMode,
} from '@cindy/model-providers';
import type { UtilityTextAttemptReason, UtilityTextFailure } from '../../../../shared/utilityTextResult';
import { useFeishuBot } from '@/hooks/useFeishuBot';
import { useProjectPickerOptions } from '@/hooks/useProjectPickerOptions';
import { useDeviceLinkProjects } from '@/hooks/useDeviceLinkProjects';
import type { SelectableDevice } from '@/hooks/useControllableDevices';
import { DeviceSwitcherPill } from '@/components/new-chat/DeviceSwitcherPill';
import { DeviceIcon } from '@/features/remote-device/DeviceIcon';
import { confirmSessionOrigin } from '@/features/device-link/confirmSessionOrigin';
import { resolveSessionRoute } from '@/lib/orcaSessionIdentity';
import {
  getWebhookReceiverOnDevice,
  upsertProjectAutomationOnDevice,
} from '../lib/schedulerTransport';
import { useWecomGroupNotificationSettings } from '@/hooks/useWecomGroupNotificationSettings';
import type { Schedule, CreateScheduleInput, ScheduleTemplate, UpdateScheduleInput } from '@cindy/maker-scheduler';
import { applyTemplateParams } from '@cindy/maker-scheduler/template-engine';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { ScriptCapabilityMultiSelect } from './ScriptCapabilityMultiSelect';
import { WebhookSourceFields } from './WebhookSourceFields';
import { GithubItemFields } from './GithubItemFields';
import { GitlabItemFields } from './GitlabItemFields';
import { GitlabPluginProjectFields } from './GitlabPluginProjectFields';
import { githubItemUrl, gitlabItemUrl, isGitlabPluginId } from '@cindy/maker-scheduler/github-item';
import { isGithubPrTriggerUrl } from '@cindy/maker-scheduler/pr-trigger';
import { usePluginEventSources } from './PluginEventSourceFields';
import { WebhookAccountManager } from './WebhookAccountManager';

import {
  getScheduleDefaultRoute,
  isEffortValue,
  rememberScheduleFormPrefs,
  useScheduleForm,
  deriveRunMode,
  hasRealBinding,
} from '../hooks/useScheduleForm';
import { useSessionReferences } from '../hooks/useSessionReferences';
import {
  buildHookCommandForScriptFile,
  buildPreRunHook,
  canSubmitSessionBinding,
  isExplicitScheduleModelUnavailable,
  missingRequiredTemplateParamLabel,
  needsBoundSessionGenerationRouteResolution,
  parsePreRunHookTimeoutMs,
  resolveScheduleGenerationProviderId,
  resolveScheduleModelEfforts,
  usesBoundSessionGenerationModel,
  parseGithubRepositories,
} from '../lib/scheduleFormLogic';
import type { RunMode, ScheduleFormState } from '../hooks/useScheduleForm';
import { BoundSessionCard } from './BoundSessionCard';
import {
  requestPluginEnginesRefresh,
  revalidateRemotePluginEngines,
  useDevicesPluginEngines,
  usePluginEngines,
  useRemotePluginEngines,
} from '@/hooks/usePluginEngines';
import { useModelRouteDevices } from '@/hooks/useModelRouteDevices';
import { deviceDisplayName } from '@/lib/deviceName';
import {
  controlledPluginEngineSources,
  remotePluginEngineChoices,
  resolveActivePluginEngine,
  type PluginEngineChoice,
  type PluginEngineSelection,
  type PluginEngineSource,
} from '@/lib/pluginEngineSelection';
import { useRemoteProviderDisable } from '@/lib/remoteProviderDisable';
import { useProviderShareAgentDevices } from '@/features/provider-share/useProviderShareAgentDevices';
import { isPluginEngineKind } from '../../../../shared/pluginEngines';
import { isProviderShareAgentDeviceId } from '../../../../shared/providerShare';
import { modelCatalogKey } from '../../../../shared/controlledModelCatalog';
import { TemplateGallery } from './TemplateGallery';
import { TemplateParamForm } from './TemplateParamForm';
import {
  formToProjectConfig,
  generateProjectScheduleId,
} from '../lib/projectAutomationConfig';
import {
  ModelEffortChip,
  ProjectChip,
  ScheduleChip,
  ScheduleSettingsButton,
  ThreadPickerInline,
} from './ScheduleChips';
import { FieldVoiceInputNotice } from '@/voice-input/FieldVoiceInputNotice';
import { useFieldVoiceInput } from '@/voice-input/useFieldVoiceInput';
import { VoiceInputButton } from '@/voice-input/VoiceInputButton';

const SCRIPT_PROTOCOL_PYTHON_EXAMPLE = `import json

print(json.dumps({
    "protocol": "cindy-script/1",
    "type": "complete",
    "resultText": "done"
}))`;

const SCRIPT_PROTOCOL_RESIDENT_PYTHON_EXAMPLE = `import json, sys, threading, time

def send(frame):
    print(json.dumps(frame), flush=True)

def heartbeat():
    while True:
        time.sleep(10)
        send({"protocol": "cindy-script/1", "type": "heartbeat"})

send({"protocol": "cindy-script/1", "type": "ready",
      "lifecycle": "resident", "heartbeatIntervalMs": 10000})
threading.Thread(target=heartbeat, daemon=True).start()

for line in sys.stdin:
    frame = json.loads(line)
    if frame.get("type") == "stop":
        break
    if frame.get("type") == "event":
        send({"protocol": "cindy-script/1", "type": "event_result",
              "seq": frame["seq"], "ok": True, "summary": frame["trigger"]})

send({"protocol": "cindy-script/1", "type": "complete"})`;

const UTILITY_ATTEMPT_REASON_KEY: Record<UtilityTextAttemptReason, string> = {
  unsupported_transport: 'unsupportedTransport',
  agent_unavailable: 'agentUnavailable',
  model_unavailable: 'modelUnavailable',
  not_authenticated: 'notAuthenticated',
  auth_probe_failed: 'authProbeFailed',
  api_key_missing: 'apiKeyMissing',
  endpoint_missing: 'endpointMissing',
  timeout: 'timeout',
  empty_response: 'emptyResponse',
  http_error: 'httpError',
  request_failed: 'requestFailed',
};

function showHookErrorToast(err: unknown, t: (key: string) => string): void {
  const ipc = extractIpcError(err);
  const message = ipc?.message?.trim()
    ? ipc.message
    : err instanceof Error
      ? err.message
      : String(err);
  toast.error(message === 'HOOK_NODE_REQUIRED' ? t('schedulerNodeMissing.generate') : message);
}

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initial: Schedule | null;
  targetDeviceId?: string | null;
  targetDeviceName?: string | null;
  selectableDevices?: readonly SelectableDevice[];
  lockTargetDevice?: boolean;
  onTargetDeviceChange?: (deviceId: string | null) => void;
  initialTemplate?: ScheduleTemplate | null;
  initialValues?: Partial<ScheduleFormState> | null;
  onSubmit: (
    input: CreateScheduleInput | UpdateScheduleInput,
    isEdit: boolean,
    targetDeviceId?: string | null,
  ) => Promise<void>;
  initialWorkingDir?: string | null;
  editProjectSchedule?: boolean;
  requestedByGhostName?: string | null;
}

const FIELD_LABEL = 'w-[4.5rem] shrink-0 text-xs leading-[1.33] text-[var(--cmd-palette-item-meta)] dark:text-[var(--settings-section-desc)]';

export function ScheduleFormDialog({
  open,
  onOpenChange,
  initial,
  targetDeviceId = null,
  targetDeviceName = null,
  selectableDevices = [],
  lockTargetDevice = false,
  onTargetDeviceChange,
  initialTemplate = null,
  initialValues = null,
  onSubmit,
  initialWorkingDir = null,
  editProjectSchedule = false,
  requestedByGhostName = null,
}: Props) {
  const { t, i18n } = useTranslation();
  const [activeTargetDeviceId, setActiveTargetDeviceId] = useState<string | null>(
    targetDeviceId ?? null,
  );
  const [deviceSwitcherOpen, setDeviceSwitcherOpen] = useState(false);
  useEffect(() => {
    if (open) {
      setActiveTargetDeviceId(targetDeviceId ?? null);
      setDeviceSwitcherOpen(false);
    }
  }, [open, targetDeviceId, initial?.id]);
  const isRemoteHost = Boolean(activeTargetDeviceId);
  const activeRemoteDeviceMeta = useMemo(
    () =>
      activeTargetDeviceId
        ? selectableDevices.find((d) => d.deviceId === activeTargetDeviceId) ?? null
        : null,
    [activeTargetDeviceId, selectableDevices],
  );
  const activeTargetDeviceName = activeTargetDeviceId
    ? (activeRemoteDeviceMeta?.name ?? targetDeviceName ?? activeTargetDeviceId)
    : null;
  const isTargetHostOffline = Boolean(
    activeTargetDeviceId && activeRemoteDeviceMeta && !activeRemoteDeviceMeta.online,
  );
  const formApi = useScheduleForm(initial);
  const [webhookReceiverReady, setWebhookReceiverReady] = useState(false);
  useEffect(() => {
    if (!open || isTargetHostOffline) {
      setWebhookReceiverReady(false);
      return;
    }
    let current = true;
    getWebhookReceiverOnDevice(activeTargetDeviceId).then(
      (receiver) => { if (current) setWebhookReceiverReady(receiver === 'cloud' || receiver === 'local'); },
      () => { if (current) setWebhookReceiverReady(false); },
    );
    return () => { current = false; };
  }, [activeTargetDeviceId, isTargetHostOffline, open]);
  const pluginEventCandidates = usePluginEventSources(!isRemoteHost);
  const pluginEventsAvailable = !isRemoteHost && (pluginEventCandidates?.length ?? 0) > 0;
  const gitlabPluginCandidate = !isRemoteHost
    ? (pluginEventCandidates?.find((candidate) => isGitlabPluginId(candidate.plugin)) ?? null)
    : null;
  const { form, setField, selectModelConfiguration, selectPluginEngine, selectModelGroup, setDestination, setRunMode, selectBoundSession, applyTemplateAgentFields, reset, toInput, validate } = formApi;
  const runMode = deriveRunMode(form);
  const isBound = hasRealBinding(form);
  const boundSessionIds = useMemo(
    () => (open && isBound ? [form.targetSessionId] : []),
    [open, isBound, form.targetSessionId],
  );
  const boundSessionReferences = useSessionReferences(boundSessionIds, open ? activeTargetDeviceId : null);
  const boundSessionReference = isBound
    ? boundSessionReferences.get(form.targetSessionId)
    : undefined;
  const boundAgentDeviceId = boundSessionReference?.agentDeviceId ?? null;
  const selectedAgentDeviceId = form.modelAgentDeviceId !== undefined
    ? form.modelAgentDeviceId || null
    : isBound ? boundAgentDeviceId : form.agentDeviceId || null;
  const catalogDeviceId = modelCatalogKey(selectedAgentDeviceId ?? activeTargetDeviceId ?? undefined, activeTargetDeviceId ?? undefined);
  const activeCatalogDeviceId = open ? catalogDeviceId : null;
  const { availableVendors, loaded: agentsLoaded, loading: agentsLoading } = useAvailableAgents(activeCatalogDeviceId);
  const modelVisibilityVersion = useModelVisibilityVersion();
  const caps = useAgentCapabilities(open ? form.agentKind : null, activeCatalogDeviceId ?? undefined);
  const localProviders = useProviders();
  const deviceProviders = useDeviceProviders(activeCatalogDeviceId ?? undefined);
  const { providers, loading: providersLoading } = catalogDeviceId ? deviceProviders : localProviders;
  const legacyRemoteCatalog = !!catalogDeviceId && deviceProviders.unsupported;
  const modelCatalogReady = (!isBound || form.modelAgentDeviceId !== undefined || !!boundSessionReference) && !caps.loading && !providersLoading;
  const hideWorkspaceFields = runMode === 'bound' || isBound;
  const [promptExpanded, setPromptExpanded] = useState(false);
  const promptExpandButtonRef = useRef<HTMLButtonElement>(null);
  const promptWasExpanded = useRef(false);
  useEffect(() => {
    if (promptWasExpanded.current && !promptExpanded) promptExpandButtonRef.current?.focus();
    promptWasExpanded.current = promptExpanded;
  }, [promptExpanded]);
  const formScrollRef = useRef<HTMLDivElement>(null);
  const formContentRef = useRef<HTMLDivElement>(null);

  const preserveTriggerScrollPosition = () => {
    const viewport = formScrollRef.current;
    const content = formContentRef.current;
    if (viewport && content && viewport.scrollTop > 0) {
      content.style.minHeight = `${viewport.scrollTop + viewport.clientHeight}px`;
    }
  };

  const releaseUnusedScrollSpace = () => {
    const viewport = formScrollRef.current;
    const content = formContentRef.current;
    if (!viewport || !content?.style.minHeight) return;
    content.style.minHeight = viewport.scrollTop > 0
      ? `${Math.min(parseFloat(content.style.minHeight), viewport.scrollTop + viewport.clientHeight)}px`
      : '';
  };
  useEffect(() => {
    promptWasExpanded.current = false;
    setPromptExpanded(false);
  }, [open, initial?.id]);
  const [submitting, setSubmitting] = useState(false);
  const [stoppingPromptVoice, setStoppingPromptVoice] = useState(false);
  const [stoppingHookVoice, setStoppingHookVoice] = useState(false);
  const promptInputRef = useRef<HTMLTextAreaElement | null>(null);
  const hookGenInputRef = useRef<HTMLTextAreaElement | null>(null);
  const submittingRef = useRef(false);
  const hookGenSubmittingRef = useRef(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  useEffect(() => { setSubmitError(null); }, [open, initial]);
  const showSubmitError = (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    const code = parseAgentErrorCode(message)?.code;
    if (code && i18n.exists(`chat.remoteError.${code}`)) {
      setSubmitError(message);
      toast.error(t(`chat.remoteError.${code}`));
    } else toast.error(message);
  };
  const [mode, setMode] = useState<'gallery' | 'form'>('form');
  const [hookTesting, setHookTesting] = useState(false);
  const [hookTestResult, setHookTestResult] = useState<Awaited<
    ReturnType<typeof window.electronAPI.maker.schedule.testPreRunHook>
  > | null>(null);
  const [hookGenOpen, setHookGenOpen] = useState(false);
  const [hookGenDesc, setHookGenDesc] = useState('');
  const [hookGenerating, setHookGenerating] = useState(false);
  const [hookGenPath, setHookGenPath] = useState<string | null>(null);
  const [hookGenFailure, setHookGenFailure] = useState<UtilityTextFailure | null>(null);
  const [hookDragOver, setHookDragOver] = useState(false);

  const applyHookScriptFile = useCallback(
    (filePath: string) => {
      if (!filePath.trim()) return;
      const command = buildHookCommandForScriptFile(filePath, {
        workingDir: form.workingDir,
        platform: window.electronAPI.platform,
      });
      setField('preRunHookCommand', command);
      setHookTestResult(null);
      setHookGenPath(null);
    },
    [form.workingDir, setField],
  );

  const browseHookScript = useCallback(async () => {
    try {
      const result = await window.electronAPI.dialog.showOpenFile({
        defaultPath: form.workingDir.trim() || undefined,
        filters: [
          { name: 'Scripts', extensions: ['mjs', 'js', 'cjs', 'py', 'sh', 'ps1', 'bat', 'cmd', 'exe'] },
          { name: 'All Files', extensions: ['*'] },
        ],
      });
      if (result.path) applyHookScriptFile(result.path);
    } catch (err) {
      showHookErrorToast(err, t);
    }
  }, [form.workingDir, applyHookScriptFile, t]);
  const [selectedTemplate, setSelectedTemplate] = useState<ScheduleTemplate | null>(null);
  const [paramValues, setParamValues] = useState<Record<string, string>>({});
  const [promptDirty, setPromptDirty] = useState(false);
  const isEdit = !!initial;
  const isProjectAutomationMode = editProjectSchedule;
  const projectWorkingDir = editProjectSchedule ? (initial?.workingDir ?? null) : null;
  const isTemplateMode = mode === 'gallery' || !!selectedTemplate;
  const isScriptMode = (form.executionMode ?? 'agent') === 'script';
  const isResidentMode = form.lifecycle === 'resident';
  const promptVoice = useFieldVoiceInput({
    draftKey: `schedule-prompt:${open}:${initial?.id ?? 'new'}:${isScriptMode}`,
    inputElementKey: promptExpanded,
    inputRef: promptInputRef,
    value: form.prompt,
    onChange: (next) => {
      if (selectedTemplate) setPromptDirty(true);
      setField('prompt', next);
    },
    active: open && !isScriptMode && (mode !== 'gallery' || isEdit || isProjectAutomationMode),
    disabled: submitting,
  });
  const hookVoice = useFieldVoiceInput({
    draftKey: `schedule-hook-gen:${open}:${hookGenOpen}`,
    inputRef: hookGenInputRef,
    value: hookGenDesc,
    onChange: (next) => setHookGenDesc(next),
    active: open && hookGenOpen,
    disabled: hookGenerating,
  });
  const pluginEnginesAllowed = !isScriptMode;
  const pluginEngineList = usePluginEngines(!isRemoteHost && (pluginEnginesAllowed || !!form.pluginEngine));
  const remoteHostPluginActive = open && isRemoteHost && !isTargetHostOffline && (pluginEnginesAllowed || !!form.pluginEngine);
  const remoteHostPluginCatalogue = useRemotePluginEngines(
    isRemoteHost && !isTargetHostOffline ? (activeTargetDeviceId ?? undefined) : undefined,
    remoteHostPluginActive ? 'once' : false,
    remoteHostPluginActive,
  );
  const hostPluginEngineList = isRemoteHost
    ? (remoteHostPluginCatalogue.engines ?? [])
    : pluginEngineList;
  const pluginEngineChoice = pluginEnginesAllowed ? form.pluginEngine ?? null : null;
  const pluginRouteActive = open && pluginEnginesAllowed && !form.primaryHostKey && !isTargetHostOffline;
  const pluginRouteDevices = useModelRouteDevices({
    controlledDeviceId: pluginRouteActive ? (activeTargetDeviceId ?? null) : undefined,
    leadAgentDeviceId: open ? (pluginEngineChoice?.deviceId ?? selectedAgentDeviceId) : null,
  });
  const rememberedPluginEngineDeviceId = pluginEngineChoice?.deviceId ?? null;
  const {
    pluginEngineDevices: sharedPluginEngineDevices,
    nameFor: providerShareDeviceName,
    isReceived: isReceivedProviderShare,
  } = useProviderShareAgentDevices(
    open && pluginEnginesAllowed ? [rememberedPluginEngineDeviceId] : [],
    open && pluginEnginesAllowed ? activeTargetDeviceId : null,
  );
  const remotePluginSources = useMemo<readonly PluginEngineSource[]>(() => {
    if (!pluginRouteActive) return [];
    if (isRemoteHost) {
      const controlledHostId = pluginRouteDevices.catalogHostDeviceId;
      const sources = controlledPluginEngineSources(
        controlledHostId,
        pluginRouteDevices.devices,
        (id) => (isReceivedProviderShare?.(id) ? providerShareDeviceName?.(id) : null),
      );
      if (
        rememberedPluginEngineDeviceId
        && controlledHostId
        && rememberedPluginEngineDeviceId !== controlledHostId
        && !sources.some(({ deviceId }) => deviceId === rememberedPluginEngineDeviceId)
      ) {
        const catalogueKey = modelCatalogKey(rememberedPluginEngineDeviceId, controlledHostId);
        if (catalogueKey) {
          const shareName = isProviderShareAgentDeviceId(rememberedPluginEngineDeviceId)
            && isReceivedProviderShare?.(rememberedPluginEngineDeviceId)
            ? providerShareDeviceName?.(rememberedPluginEngineDeviceId)
            : null;
          sources.push({
            deviceId: rememberedPluginEngineDeviceId,
            name: shareName ?? selectableDevices.find((item) => item.deviceId === rememberedPluginEngineDeviceId)?.name ?? null,
            catalogueKey,
          });
        }
      }
      return sources;
    }
    const sources: PluginEngineSource[] = (pluginRouteDevices.devices ?? [])
      .filter(({ deviceId }) => !isProviderShareAgentDeviceId(deviceId))
      .map(({ deviceId, name }) => ({ deviceId, name }));
    for (const { deviceId, name } of sharedPluginEngineDevices) sources.push({ deviceId, name: name || null });
    if (isProviderShareAgentDeviceId(rememberedPluginEngineDeviceId)
      && !sources.some(({ deviceId }) => deviceId === rememberedPluginEngineDeviceId)) {
      sources.push({ deviceId: rememberedPluginEngineDeviceId!, name: providerShareDeviceName(rememberedPluginEngineDeviceId) });
    }
    return sources;
  }, [
    pluginRouteActive,
    isRemoteHost,
    pluginRouteDevices.catalogHostDeviceId,
    pluginRouteDevices.devices,
    sharedPluginEngineDevices,
    rememberedPluginEngineDeviceId,
    providerShareDeviceName,
    isReceivedProviderShare,
    selectableDevices,
  ]);
  const remotePluginCatalogueKeys = useMemo(
    () => remotePluginSources.map((device) => device.catalogueKey ?? device.deviceId),
    [remotePluginSources],
  );
  const { catalogues: remotePluginCatalogues, read: readRemotePluginCatalogues } = useDevicesPluginEngines(remotePluginCatalogueKeys);
  const activeRemotePluginDeviceId = pluginEngineChoice?.deviceId ?? null;
  const activeRemotePluginSource = activeRemotePluginDeviceId
    ? remotePluginSources.find((device) => device.deviceId === activeRemotePluginDeviceId) ?? null
    : null;
  const activeRemotePluginCatalogueKey = activeRemotePluginSource
    ? (activeRemotePluginSource.catalogueKey ?? activeRemotePluginSource.deviceId)
    : null;
  useEffect(() => {
    if (open && activeRemotePluginCatalogueKey) {
      readRemotePluginCatalogues(activeRemotePluginCatalogueKey);
    }
  }, [open, activeRemotePluginCatalogueKey, readRemotePluginCatalogues]);
  const shareCheck = useRef<symbol | null>(null);
  const [checkingShare, setCheckingShare] = useState(false);
  useLayoutEffect(() => () => {
    if (shareCheck.current) {
      shareCheck.current = null;
      submittingRef.current = false;
      setCheckingShare(false);
    }
  }, [open, initial?.id, activeTargetDeviceId, isTargetHostOffline, form]);
  const remoteDisable = useRemoteProviderDisable();
  const pluginEngineChoices = useMemo<readonly PluginEngineChoice[]>(() => {
    const remote = remotePluginEngineChoices(
      remotePluginSources,
      remotePluginCatalogues,
      deviceDisplayName,
      hostPluginEngineList,
      isRemoteHost ? undefined : remoteDisable,
    );
    return remote.length ? [...hostPluginEngineList, ...remote] : hostPluginEngineList;
  }, [isRemoteHost, hostPluginEngineList, remotePluginSources, remotePluginCatalogues, remoteDisable]);
  const hasLocalPluginEnginesRef = useRef(false);
  hasLocalPluginEnginesRef.current = pluginEngineList.length > 0;
  const readPluginEngineCatalogues = useCallback(() => {
    if (isRemoteHost) {
      remoteHostPluginCatalogue.refresh();
      readRemotePluginCatalogues();
      return;
    }
    if (hasLocalPluginEnginesRef.current) requestPluginEnginesRefresh();
    readRemotePluginCatalogues();
  }, [isRemoteHost, remoteHostPluginCatalogue, readRemotePluginCatalogues]);
  const hostPluginCatalogueUnknown = isRemoteHost
    && !activeRemotePluginDeviceId
    && (remoteHostPluginCatalogue.engines === null || !remoteHostPluginCatalogue.settled);
  const remotePluginCatalogueUnknown = !!activeRemotePluginDeviceId
    && (!activeRemotePluginCatalogueKey
      || (remotePluginCatalogues.get(activeRemotePluginCatalogueKey) ?? null) === null);
  const pluginEngineUnavailable = !!pluginEngineChoice
    && !hostPluginCatalogueUnknown
    && !remotePluginCatalogueUnknown
    && !resolveActivePluginEngine(pluginEngineChoices, pluginEngineChoice, undefined, providers);
  const schedulePluginEngines = useMemo(
    () => pluginEnginesAllowed && (pluginEngineChoices.length > 0 || remotePluginCatalogueKeys.length > 0 || !!pluginEngineChoice)
      ? {
          engines: pluginEngineChoices,
          active: pluginEngineChoice,
          readCatalogue: readPluginEngineCatalogues,
          onSelect: (selection: PluginEngineSelection) => {
            const sameChoice = selection.providerId === pluginEngineChoice?.providerId
              && (selection.deviceId ?? null) === (pluginEngineChoice?.deviceId ?? null);
            const effort = selection.effort ?? (sameChoice ? pluginEngineChoice?.effort : undefined);
            selectPluginEngine({
              providerId: selection.providerId,
              modelId: selection.modelId,
              ...(selection.deviceId ? { deviceId: selection.deviceId } : {}),
              ...(effort ? { effort } : {}),
            });
          },
        }
      : undefined,
    [
      pluginEnginesAllowed,
      pluginEngineChoices,
      remotePluginCatalogueKeys.length,
      pluginEngineChoice,
      readPluginEngineCatalogues,
      selectPluginEngine,
    ],
  );
  const modelGroupsAllowed = !isScriptMode;
  const navigateToModelGroups = useNavigate();
  const { config: modelGroupsConfig } = useModelGroups(modelGroupsAllowed);
  const scheduleModelGroupId = form.modelGroup;
  const scheduleModelGroups = useMemo(
    () => modelGroupsAllowed
      ? {
          config: modelGroupsConfig,
          active: scheduleModelGroupId && modelGroupsConfig.routes.some((route) => route.id === scheduleModelGroupId)
            ? { type: 'route' as const, id: scheduleModelGroupId }
            : null,
          onSelect: (selection: ModelGroupSelection) => selectModelGroup(selection.id),
          onAttach: (selection: ModelGroupSelection) => selectModelGroup(selection.id),
          onManage: () => navigateToModelGroups('/settings?tab=model-groups'),
        }
      : undefined,
    [modelGroupsAllowed, modelGroupsConfig, scheduleModelGroupId, selectModelGroup, navigateToModelGroups],
  );
  const usePluginSource = form.preRunSource === 'plugin' && !isProjectAutomationMode;
  const setPreRunPluginId = useCallback((pluginId: string) => setField('preRunPluginId', pluginId), [setField]);
  const submitLabel = isEdit
    ? t('scheduler.editor.promptDialog.save')
    : t('scheduler.editor.promptDialog.create');
  const triggerMode = form.prEnabled || form.webhookEnabled ? 'webhook' : form.manual ? 'manually' : 'automatic';
  const eventMode = triggerMode === 'webhook';
  const prIsGitlab = !!form.prEnabled && !!form.prUrl && !isGithubPrTriggerUrl(form.prUrl);
  const githubItemScope = (!!form.prEnabled && !prIsGitlab) || form.webhookPreset === 'github-item'
    || (form.webhookPreset === 'github-app' && form.githubItemNumber !== undefined);
  const gitlabItemScope = prIsGitlab || form.webhookPreset === 'gitlab-item' || form.webhookPreset === 'gitlab-mr-poll'
    || ((form.webhookPreset === 'gitlab' || form.webhookPreset === 'gitlab-token' || form.webhookPreset === 'gitlab-plugin')
      && form.gitlabItemNumber !== undefined);
  const gitlabMrItem = prIsGitlab || form.gitlabItemKind === 'mr';
  const chooseWebhookPreset = (value: string) => {
    setField('webhookPreset', value);
    if (value === 'gitlab-plugin' && gitlabPluginCandidate && form.gitlabPluginId !== gitlabPluginCandidate.plugin) {
      setField('gitlabPluginId', gitlabPluginCandidate.plugin);
    }
  };
  const itemScope = githubItemScope || gitlabItemScope;
  const githubItemDefaultRepository = form.githubItemRepository
    || (() => { const repositories = parseGithubRepositories(form.webhookRepositories); return repositories.length === 1 ? repositories[0] : undefined; })();
  const leaveItemScope = () => {
    if (form.prEnabled) setField('prEnabled', false);
    setField('webhookEnabled', true);
    setField('githubItemNumber', undefined);
    setField('gitlabItemNumber', undefined);
    setField('gitlabItemKind', undefined);
  };
  const enterGithubItemPending = () => {
    leaveItemScope();
    setField('webhookPreset', 'github-item');
  };
  const enterGitlabItemPending = () => {
    leaveItemScope();
    setField('webhookPreset', 'gitlab-item');
  };
  const webhookSettingsVisible = !isProjectAutomationMode && form.webhookEnabled
    && (webhookReceiverReady || form.webhookPreset === 'plugin' || form.webhookPreset === 'gitlab-plugin' || form.webhookPreset === 'gitlab-mr-poll');

  const maybeTeammateSchedule = isProjectAutomationMode && !!initial?.projectConfigId
    && !!teammateFolderOfProjectPath(projectWorkingDir);
  const [ownTeammateProject, setOwnTeammateProject] = useState<string | null>(null);
  const isTeammateSchedule = maybeTeammateSchedule && ownTeammateProject === projectWorkingDir;
  const [teammateModelReady, setTeammateModelReady] = useState(false);
  const [teammateModelReadError, setTeammateModelReadError] = useState(false);
  const initialId = initial?.id;
  useEffect(() => {
    if (!open) return;
    reset(initial, initialValues ?? undefined);
    setMode('form');
    setSelectedTemplate(null);
    setParamValues({});
    setPromptDirty(false);
    setHookTesting(false);
    setHookDragOver(false);
    setHookTestResult(null);
    setHookGenOpen(false);
    setHookGenDesc('');
    setHookGenerating(false);
    setHookGenPath(null);
    setHookGenFailure(null);
    const prefill = projectWorkingDir ?? initialWorkingDir;
    if (prefill) {
      setField('workspaceKind', 'project');
      setField('workingDir', prefill);
    }
  }, [
    open,
    initialId,
    reset,
    initial,
    initialValues,
    isProjectAutomationMode,
    projectWorkingDir,
    initialWorkingDir,
    setField,
  ]);

  const teammateModelReadFailedText = t('scheduler.editor.reviewModelReadFailed');
  useEffect(() => {
    if (!open || !maybeTeammateSchedule || !projectWorkingDir) return;
    let current = true;
    setOwnTeammateProject(null);
    setTeammateModelReady(false);
    setTeammateModelReadError(false);
    void window.electronAPI.localDb.bots.ownsProject(projectWorkingDir).then(async ownsProject => {
      if (!current) return;
      if (!ownsProject) { setTeammateModelReady(true); return; }
      const result = await window.electronAPI.fileBrowser.readFile({
        workdir: projectWorkingDir, relPath: PROJECT_AUTOMATION_REL_SEGMENTS.join('/'),
      });
      if (!result.ok || result.data.truncated) throw new Error('unreadable config');
      const file = JSON.parse(result.data.content);
      const config = file.version === 1 && Array.isArray(file.schedules)
        ? file.schedules.find((item: { id?: string }) => item.id === initial?.projectConfigId) : null;
      if (!config) throw new Error('missing automation');
      if (!current) return;
      setOwnTeammateProject(projectWorkingDir);
      setField('followTeammateModel', config.followTeammateModel === true && !config.model?.trim());
      setTeammateModelReady(true);
    }).catch(() => {
      if (current) setTeammateModelReadError(true);
    });
    return () => { current = false; };
  }, [open, maybeTeammateSchedule, projectWorkingDir, initial, initialId, initial?.projectConfigId, setField]);

  const runHookGenerate = useCallback(async () => {
    if (hookGenerating || hookGenSubmittingRef.current) return;
    let nextDesc = hookGenDesc;
    if (hookVoice.isBusy) {
      hookGenSubmittingRef.current = true;
      setStoppingHookVoice(true);
      try {
        const stoppedDesc = await hookVoice.stop();
        if (stoppedDesc === null) return;
        nextDesc = stoppedDesc;
      } finally {
        hookGenSubmittingRef.current = false;
        setStoppingHookVoice(false);
      }
    }
    const description = nextDesc.trim();
    if (!description) return;
    const hasSessionTarget = hasRealBinding(form);
    const remoteAgentLocation = selectedAgentDeviceId;
    const resolveBoundSessionRoute = !remoteAgentLocation && needsBoundSessionGenerationRouteResolution(form);
    const inheritsBoundSessionModel = usesBoundSessionGenerationModel(form);
    const providerId = remoteAgentLocation
      ? undefined
      : resolveBoundSessionRoute
      ? form.providerId.trim() || undefined
      : resolveScheduleGenerationProviderId({
        providers,
        providerId: form.providerId,
        model: form.model,
        agentKind: form.agentKind,
      });
    if (!remoteAgentLocation && !resolveBoundSessionRoute && !providerId) {
      toast.warning(t('scheduler.editor.validation.modelUnavailable', { model: form.model }));
      return;
    }
    setHookGenerating(true);
    setHookGenPath(null);
    setHookGenFailure(null);
    try {
      const result = await window.electronAPI.maker.schedule.generatePreRunHook({
        description,
        scheduleName: form.name.trim() || undefined,
        providerId: providerId ?? undefined,
        modelAgentDeviceId: remoteAgentLocation ? undefined : form.modelAgentDeviceId,
        agentKind: remoteAgentLocation || (resolveBoundSessionRoute && form.modelAgentDeviceId !== '')
          ? undefined : form.agentKind,
        model: inheritsBoundSessionModel || remoteAgentLocation ? undefined : form.model.trim() || undefined,
        workingDir: hasSessionTarget ? undefined : form.workingDir.trim() || undefined,
        targetSessionId: hasSessionTarget ? form.targetSessionId.trim() : undefined,
        resolveBoundSessionRoute: resolveBoundSessionRoute ? true : undefined,
        currentCommand: form.preRunHookCommand.trim() || undefined,
      });
      if (!result.ok) {
        setHookGenFailure(result);
        return;
      }
      setField('preRunHookCommand', result.command);
      setHookTestResult(result.test);
      setHookGenPath(result.filePath);
      setHookGenOpen(false);
      setHookGenDesc('');
    } catch (err) {
      showHookErrorToast(err, t);
    } finally {
      setHookGenerating(false);
    }
  }, [
    hookGenDesc,
    hookGenerating,
    hookVoice.isBusy,
    hookVoice.stop,
    providers,
    form.name,
    form.providerId,
    selectedAgentDeviceId,
    form.modelAgentDeviceId,
    form.effort,
    form.agentKind,
    form.model,
    form.workingDir,
    form.targetSessionId,
    form.persistentSession,
    form.preRunHookCommand,
    form.executionMode,
    setField,
    t,
  ]);

  const runHookTest = useCallback(async () => {
    const command = form.preRunHookCommand.trim();
    if (!command || hookTesting) return;
    setHookTesting(true);
    setHookTestResult(null);
    try {
      const result = await window.electronAPI.maker.schedule.testPreRunHook({
        command,
        timeoutMs: Math.min(parsePreRunHookTimeoutMs(form.preRunHookTimeoutSec) ?? 30_000, 300_000),
        workingDir: hasRealBinding(form) ? undefined : form.workingDir.trim() || undefined,
        targetSessionId: hasRealBinding(form) ? form.targetSessionId.trim() : undefined,
        scheduleName: form.name.trim() || undefined,
      });
      setHookTestResult(result);
    } catch (err) {
      showHookErrorToast(err, t);
    } finally {
      setHookTesting(false);
    }
  }, [form.preRunHookCommand, form.preRunHookTimeoutSec, form.workingDir, form.targetSessionId, form.name, hookTesting, t]);

  const applyTemplateToForm = useCallback((template: ScheduleTemplate) => {
    setSelectedTemplate(template);
    if (template.name) setField('name', template.name);
    if (template.prompt !== undefined) setField('prompt', template.prompt);
    if (template.cronExpr) setField('cronExpr', template.cronExpr);
    if (template.timezone) setField('timezone', template.timezone);
    if (template.recurring !== undefined) {
      setField('recurring', template.recurring);
      setField('manual', false);
    }
    applyTemplateAgentFields(template, localProviders.providers);
    if (template.useWorktree !== undefined) setField('useWorktree', template.useWorktree);
    if (template.useWorktree) {
      setField('workspaceKind', 'project');
      setField('targetSessionId', '');
    }
    if (template.persistentSession !== undefined) setField('persistentSession', template.persistentSession);
    if (template.silentWhenIdle !== undefined) setField('silentWhenIdle', template.silentWhenIdle);
    if (template.notify) {
      setField('notifyDesktop', template.notify.desktop);
      setField('notifyFeishu', template.notify.feishu);
      setField('notifyWecomGroup', template.notify.wecomGroup === true);
    }
    const initParams: Record<string, string> = {};
    for (const parameter of template.parameters ?? []) {
      if (parameter.default !== undefined) initParams[parameter.key] = parameter.default;
    }
    setParamValues(initParams);
    setPromptDirty(false);
    setMode('form');
  }, [setField, applyTemplateAgentFields, localProviders.providers]);

  const appliedInitialTemplate = useRef<string | null>(null);
  const initialTemplatePending = !!initialTemplate && appliedInitialTemplate.current !== initialTemplate.id;
  useEffect(() => {
    if (!open || !initialTemplate || isEdit || isProjectAutomationMode) {
      appliedInitialTemplate.current = null;
      return;
    }
    if (appliedInitialTemplate.current === initialTemplate.id) return;
    appliedInitialTemplate.current = initialTemplate.id;
    applyTemplateToForm(initialTemplate);
  }, [open, initialTemplate, isEdit, isProjectAutomationMode, applyTemplateToForm]);

  useEffect(() => {
    if (!selectedTemplate || promptDirty) return;
    try {
      setField(
        'prompt',
        applyTemplateParams(selectedTemplate.prompt ?? '', paramValues, selectedTemplate.parameters),
      );
    } catch {
    }
  }, [selectedTemplate, paramValues, promptDirty, setField]);

  const feishuBotReady = useFeishuBot().status === 'connected';
  const wecomGroupSettings = useWecomGroupNotificationSettings();
  const wecomGroupReady = wecomGroupSettings.configured && wecomGroupSettings.enabled;
  const [cindyGroups, setCindyGroups] = useState<import('@cindy/maker-shared/schedule-types').ScheduleGroupDeliveryTarget[]>([]);
  const [groupPickerOpen, setGroupPickerOpen] = useState(false);
  const [groupSenderPickerOpen, setGroupSenderPickerOpen] = useState(false);
  useEffect(() => {
    if (!open || isProjectAutomationMode || form.executionMode === 'script') return;
    let cancelled = false;
    void window.electronAPI?.maker?.schedule?.groupDeliveryTargets?.()
      .then(targets => { if (!cancelled) setCindyGroups(targets); })
      .catch(() => { if (!cancelled) setCindyGroups([]); });
    return () => {
      cancelled = true;
      setCindyGroups([]);
    };
  }, [open, isProjectAutomationMode, form.executionMode]);
  const selectedCindyGroup = useMemo(
    () => (form.groupDelivery ? cindyGroups.find((g) => g.id === form.groupDelivery?.groupId) ?? null : null),
    [cindyGroups, form.groupDelivery],
  );
  const selectedCindyGroupSenderLabel = useMemo(() => {
    const gd = form.groupDelivery;
    if (!gd) return '';
    if (gd.sender === 'assistant') return t('scheduler.editor.fields.groupSenderAssistant');
    const matched = selectedCindyGroup?.eligibleBuddies.find((b) => b.botId === gd.botId);
    return matched?.name ?? gd.botId ?? t('scheduler.editor.fields.groupSenderAssistant');
  }, [form.groupDelivery, selectedCindyGroup, t]);
  const navigate = useNavigate();
  const openReferencedSession = useCallback(
    async (sessionId: string) => {
      if (activeTargetDeviceId) {
        if (isTargetHostOffline) {
          toast.info(t('scheduler.devicePicker.offlineActionHint'));
          return;
        }
        try {
          const remoteSession = await confirmSessionOrigin(
            sessionId,
            activeTargetDeviceId,
            () => true,
          );
          const route = await resolveSessionRoute(sessionId, remoteSession, { remote: true });
          onOpenChange(false);
          navigate(route);
        } catch {
          toast.error(t('scheduler.runs.sessionUnavailable'));
        }
        return;
      }
      try {
        const [reference] = await sessionService.resolveReferences([sessionId]);
        if (reference?.state !== 'available') {
          toast.error(t('scheduler.runs.sessionDeleted'));
          return;
        }
        onOpenChange(false);
        navigate(`/cc-agent/${sessionId}`);
      } catch {
        toast.error(t('scheduler.runs.sessionUnavailable'));
      }
    },
    [activeTargetDeviceId, isTargetHostOffline, navigate, onOpenChange, t],
  );
  const goConfigFeishuBot = () => {
    onOpenChange(false);
    navigate('/settings?tab=im-bot&imGroup=personal');
  };
  const goConfigWecomGroup = () => {
    onOpenChange(false);
    navigate('/settings?tab=im-bot&imGroup=personal');
  };

  const projectOptions = useProjectPickerOptions();
  const remoteProjects = useDeviceLinkProjects(
    activeTargetDeviceId,
    activeTargetDeviceName,
    open && isRemoteHost && !isTargetHostOffline,
  );
  const effectiveProjectOptions = isRemoteHost ? remoteProjects.projects : projectOptions;
  const remoteProjectScope = useMemo(
    () =>
      activeTargetDeviceId
        ? {
            deviceId: activeTargetDeviceId,
            deviceName: activeTargetDeviceName ?? activeTargetDeviceId,
            status:
              remoteProjects.status === 'idle' ? ('loading' as const) : remoteProjects.status,
            error: remoteProjects.error,
            retry: remoteProjects.retry,
          }
        : undefined,
    [
      activeTargetDeviceId,
      activeTargetDeviceName,
      remoteProjects.error,
      remoteProjects.retry,
      remoteProjects.status,
    ],
  );

  const handleSwitchTargetDevice = useCallback(
    (nextDeviceId: string | null) => {
      if (nextDeviceId === activeTargetDeviceId) return;
      setActiveTargetDeviceId(nextDeviceId);
      onTargetDeviceChange?.(nextDeviceId);
      setField('workingDir', '');
      setField('useWorktree', false);
      setField('targetSessionId', '');
      setField('model', '');
      setField('providerId', '');
      setField('effort', '');
      setField('modelAgentKind', undefined);
      setField('agentDeviceId', '');
      setField('modelAgentDeviceId', undefined);
      setField('modelGroup', undefined);
      setField('preRunPluginId', '');
      if (nextDeviceId && (form.webhookPreset === 'plugin' || form.webhookPreset === 'gitlab-plugin')) {
        setField('webhookEnabled', false);
      }
      setHookGenOpen(false);
      setHookTestResult(null);
      setSubmitError(null);
    },
    [activeTargetDeviceId, form.webhookPreset, onTargetDeviceChange, setField],
  );

  const currentModel = useMemo(() => {
    const list = caps.capabilities?.availableModels ?? [];
    return form.model ? list.find((m) => m.id === form.model) : undefined;
  }, [caps.capabilities, form.model]);

  const currentModelEfforts = useMemo(() => {
    return resolveScheduleModelEfforts({
      providers,
      providerId: form.providerId,
      model: form.model,
      agentKind: form.agentKind,
      fallbackEfforts: currentModel?.efforts,
    });
  }, [currentModel, form.agentKind, form.model, form.providerId, providers]);

  const resolvesImplicitDefault = open && !isEdit && !editProjectSchedule && !isScriptMode
    && !form.modelAgentKind && !initialTemplatePending && !selectedTemplate?.model?.trim()
    && !initialValues?.model && !form.targetSessionId.trim() && !selectedAgentDeviceId
    && !isTargetHostOffline;
  const requiredDefaultAgent = initialValues?.agentKind
    ?? (selectedTemplate?.providerId?.trim() ? selectedTemplate.agentKind : undefined);
  const preferredDefaultAgent = selectedTemplate?.agentKind ?? form.agentKind;
  const defaultAgents = useMemo(() => (requiredDefaultAgent ? [requiredDefaultAgent]
    : [preferredDefaultAgent, ...(['claude-code', 'codex', 'pi'] as const).filter((agent) => agent !== preferredDefaultAgent)])
    .filter((agent) => !agentsLoaded || availableVendors.has(agent === 'claude-code' ? 'cc' : agent)),
  [requiredDefaultAgent, preferredDefaultAgent, agentsLoaded, availableVendors]);
  const claudeDefaultCaps = useAgentCapabilities(
    resolvesImplicitDefault && form.agentKind !== 'claude-code'
      && defaultAgents.includes('claude-code') ? 'claude-code' : null,
    catalogDeviceId ?? undefined,
  );
  const codexDefaultCaps = useAgentCapabilities(
    resolvesImplicitDefault && form.agentKind !== 'codex'
      && defaultAgents.includes('codex') ? 'codex' : null,
    catalogDeviceId ?? undefined,
  );
  const piDefaultCaps = useAgentCapabilities(
    resolvesImplicitDefault && form.agentKind !== 'pi'
      && defaultAgents.includes('pi') ? 'pi' : null,
    catalogDeviceId ?? undefined,
  );
  const defaultCapabilitiesLoading = resolvesImplicitDefault && (caps.loading
    || claudeDefaultCaps.loading || codexDefaultCaps.loading || piDefaultCaps.loading);

  useEffect(() => {
    if (!resolvesImplicitDefault || defaultCapabilitiesLoading || providersLoading || (!agentsLoaded && agentsLoading)) return;
    const requiredProvider = selectedTemplate?.providerId ?? initialValues?.providerId;
    void modelVisibilityVersion;
    for (const agent of defaultAgents) {
      const capability = agent === form.agentKind ? caps.capabilities
        : agent === 'claude-code' ? claudeDefaultCaps.capabilities
          : agent === 'codex' ? codexDefaultCaps.capabilities : piDefaultCaps.capabilities;
      const candidates = providers.map((provider) => ({ ...provider,
        models: { ...provider.models, [agent]: (provider.models[agent] ?? []).filter((model) =>
          !isExplicitScheduleModelUnavailable(model.id, capability?.availableModels)) },
      }));
      const route = getScheduleDefaultRoute(agent, candidates, requiredProvider);
      if (!route.model) continue;
      if (form.agentKind !== agent) setField('agentKind', agent);
      if (form.model !== route.model) setField('model', route.model);
      if (form.providerId !== (route.providerId ?? '')) setField('providerId', route.providerId ?? '');
      return;
    }
    if (form.model) setField('model', '');
    if (form.providerId !== (requiredProvider ?? '')) setField('providerId', requiredProvider ?? '');
    if (form.effort) setField('effort', '');
  }, [resolvesImplicitDefault, defaultCapabilitiesLoading, defaultAgents, selectedTemplate, initialValues,
    providersLoading, agentsLoaded, agentsLoading, providers, modelVisibilityVersion,
    caps.capabilities, claudeDefaultCaps.capabilities, codexDefaultCaps.capabilities, piDefaultCaps.capabilities,
    form.agentKind, form.model, form.providerId, form.effort, setField]);

  const modelUnavailable = !isScriptMode && !pluginEngineChoice && !scheduleModelGroups?.active && modelCatalogReady && (
    (!!form.model.trim() && (
      (agentsLoaded && !availableVendors.has(form.agentKind === 'claude-code' ? 'cc' : form.agentKind))
      || (!legacyRemoteCatalog && !effectiveSourceIdForModel(providers, form.providerId || null, form.model, form.agentKind))
      || isExplicitScheduleModelUnavailable(form.model, caps.capabilities?.availableModels)
    )) || (!isEdit && !isBound && !agentsLoading && !form.model.trim())
  );

  useEffect(() => {
    if (!isBound || !boundSessionReference || !form.model.trim() || form.modelAgentDeviceId !== undefined) return;
    const location = boundSessionReference.agentDeviceId ?? '';
    if ((form.agentDeviceId ?? '') !== location) setField('agentDeviceId', location);
  }, [isBound, boundSessionReference, form.model, form.agentDeviceId, form.modelAgentDeviceId, setField]);

  useEffect(() => {
    if (isEdit || editProjectSchedule || !modelCatalogReady || form.modelAgentKind || !currentModelEfforts) return;
    const allowed = currentModelEfforts as readonly string[];
    if (!allowed.includes(form.effort)) {
      const sourceId = effectiveSourceIdForModel(providers, form.providerId || null, form.model, form.agentKind);
      const source = providers.find((provider) => provider.id === sourceId);
      const recommended = source ? getModel(source, form.model, form.agentKind)?.defaultEffort : null;
      const effort = recommended && isEffortValue(recommended) && allowed.includes(recommended) ? recommended : '';
      if (effort !== form.effort) setField('effort', effort);
    }
  }, [isEdit, editProjectSchedule, providers, form.providerId, form.model, form.agentKind, modelCatalogReady, form.modelAgentKind, currentModelEfforts, form.effort, setField]);

  const showFastModeToggle = Boolean(
    caps.capabilities?.hasFastMode &&
      currentModel &&
      sessionModelSupportsFastMode(providers, form.providerId ?? null, currentModel.id, form.agentKind),
  );

  useEffect(() => {
    if (!isEdit && !editProjectSchedule && modelCatalogReady && !form.modelAgentKind && providers.length > 0 && form.fastMode && !showFastModeToggle) {
      setField('fastMode', false);
    }
  }, [isEdit, editProjectSchedule, modelCatalogReady, form.modelAgentKind, providers.length, form.fastMode, showFastModeToggle, setField]);

  const awaitingNewModelCatalog = !isEdit && !editProjectSchedule && !isScriptMode && !isBound
    && (!modelCatalogReady || defaultCapabilitiesLoading || (!agentsLoaded && agentsLoading));

  const submitBusy = submitting || stoppingPromptVoice;

  const handleSubmit = async () => {
    if (submitBusy || submittingRef.current || checkingShare || awaitingNewModelCatalog || (maybeTeammateSchedule && !teammateModelReady)) return;
    submittingRef.current = true;
    let promptOverride: Partial<ScheduleFormState> | undefined;
    let voiceChangedPrompt = false;
    if (promptVoice.isBusy) {
      setStoppingPromptVoice(true);
      try {
        const finalPrompt = await promptVoice.stop();
        if (finalPrompt === null) {
          submittingRef.current = false;
          return;
        }
        promptOverride = { prompt: finalPrompt };
        voiceChangedPrompt = finalPrompt !== form.prompt;
      } finally {
        setStoppingPromptVoice(false);
      }
    }
    const effectiveForm = promptOverride ? { ...form, ...promptOverride } : form;
    setSubmitError(null);
    const err = validate(promptOverride);
    if (err) {
      submittingRef.current = false;
      toast.warning(t(err.key, err.values));
      return;
    }
    if (!canSubmitSessionBinding(effectiveForm.executionMode ?? 'agent', runMode, boundSessionReference)) {
      submittingRef.current = false;
      toast.warning(t(
        boundSessionReference?.state === 'available' && boundSessionReference.status === 'archived'
          ? 'scheduler.editor.thread.archivedBinding'
          : boundSessionReference
            ? 'scheduler.editor.thread.deletedBinding'
            : 'scheduler.runs.sessionUnavailable',
      ));
      return;
    }
    if (modelUnavailable) {
      submittingRef.current = false;
      toast.warning(t('scheduler.editor.validation.modelUnavailable', { model: effectiveForm.model }));
      return;
    }
    if (isTargetHostOffline) {
      submittingRef.current = false;
      toast.info(t('scheduler.devicePicker.offlineActionHint'));
      return;
    }
    let unavailable = pluginEngineUnavailable;
    if (isRemoteHost && activeTargetDeviceId && pluginEngineChoice && activeRemotePluginDeviceId
      && isProviderShareAgentDeviceId(activeRemotePluginDeviceId)) {
      const key = modelCatalogKey(activeRemotePluginDeviceId, activeTargetDeviceId)!;
      const check = Symbol();
      shareCheck.current = check;
      setCheckingShare(true);
      const result = await revalidateRemotePluginEngines(key, () => shareCheck.current === check);
      if (shareCheck.current !== check) return;
      shareCheck.current = null;
      setCheckingShare(false);
      if (result.kind === 'superseded') {
        submittingRef.current = false;
        return;
      }
      if (result.engines !== null) {
        const choices = remotePluginEngineChoices(
          [{ deviceId: activeRemotePluginDeviceId, catalogueKey: key, name: null }],
          new Map([[key, result.engines]]), deviceDisplayName,
        );
        unavailable = !resolveActivePluginEngine(choices, pluginEngineChoice, undefined, providers);
      }
    }
    if (unavailable) {
      submittingRef.current = false;
      toast.warning(t('scheduler.editor.validation.pluginEngineUnavailable'));
      return;
    }
    if (isProjectAutomationMode && projectWorkingDir) {
      const id = initial?.projectConfigId ?? generateProjectScheduleId();
      const config = formToProjectConfig(effectiveForm, id);
      setSubmitting(true);
      try {
        await upsertProjectAutomationOnDevice(activeTargetDeviceId, {
          workingDir: projectWorkingDir,
          config,
        });
        onOpenChange(false);
      } catch (e) {
        showSubmitError(e);
      } finally {
        submittingRef.current = false;
        setSubmitting(false);
      }
      return;
    }
    let input = toInput(promptOverride);
    const originalDelivery = initial?.groupDelivery;
    const delivery = input.groupDelivery;
    if (initial && delivery?.groupId === originalDelivery?.groupId
      && delivery?.sender === originalDelivery?.sender && delivery?.botId === originalDelivery?.botId
      && delivery?.threadRootId === originalDelivery?.threadRootId) {
      const { groupDelivery: _unchanged, ...withoutDelivery } = input;
      input = withoutDelivery;
    }
    if (selectedTemplate && !promptDirty && !voiceChangedPrompt) {
      const missingLabel = missingRequiredTemplateParamLabel(selectedTemplate, paramValues);
      if (missingLabel) {
        submittingRef.current = false;
        toast.warning(t('scheduler.editor.validation.templateParamRequired', { label: missingLabel }));
        return;
      }
      try {
        input = {
          ...input,
          prompt: applyTemplateParams(selectedTemplate.prompt ?? '', paramValues, selectedTemplate.parameters),
        };
      } catch {
        submittingRef.current = false;
        toast.warning(t('scheduler.editor.validation.templateApplyFailed'));
        return;
      }
    }
    setSubmitting(true);
    try {
      if (activeTargetDeviceId) {
        await onSubmit(input, isEdit, activeTargetDeviceId);
      } else {
        await onSubmit(input, isEdit);
      }
      if (!isEdit && !isRemoteHost) rememberScheduleFormPrefs(effectiveForm);
      onOpenChange(false);
    } catch (e) {
      showSubmitError(e);
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  const promptField = (className: string, autoFocus?: boolean) => (
    <textarea
      ref={promptInputRef}
      value={promptVoice.displayText}
      readOnly={promptVoice.isBusy}
      onChange={(e) => {
        if (selectedTemplate) setPromptDirty(true);
        setField('prompt', e.target.value);
      }}
      placeholder={t('scheduler.editor.promptDialog.promptPlaceholder')}
      aria-label={t('scheduler.editor.fields.prompt')}
      autoFocus={autoFocus}
      className={cn(
        'h-full w-full resize-none bg-transparent text-sm leading-[1.43] outline-none',
        'text-[var(--settings-input-text)] placeholder-[var(--settings-input-placeholder)]',
        'select-text',
        className,
      )}
    />
  );

  return (
    <Dialog.Root open={open} onOpenChange={(v) => !submitBusy && onOpenChange(v)}>
      <Dialog.Portal>
        <Dialog.Overlay
          className={cn('modal-scrim fixed inset-0 z-modal')}
          style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
        />
        <Dialog.Content
          aria-describedby={undefined}
          onPointerDownOutside={(e) => e.preventDefault()}
          onInteractOutside={(e) => e.preventDefault()}
          onEscapeKeyDown={(e) => {
            if (promptVoice.isBusy || hookVoice.isBusy) {
              e.preventDefault();
            } else if (promptExpanded) {
              e.preventDefault();
              setPromptExpanded(false);
            } else if (submitBusy) {
              e.preventDefault();
            }
          }}
          className={cn(
            'modal-panel fixed left-1/2 top-1/2 z-modal -translate-x-1/2 -translate-y-1/2',
            'flex h-[640px] max-h-[88vh] w-[760px] max-w-[calc(100vw-32px)] flex-col overflow-hidden',
          )}
          style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
        >
          <header
            inert={promptExpanded || undefined}
            className="flex min-h-[72px] shrink-0 items-center gap-4 pt-4 pr-4 pb-3.5 pl-6"
          >
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <Dialog.Title className="text-24 font-medium leading-[1.33] text-[var(--msg-assistant-text)]">
                {isProjectAutomationMode
                  ? isEdit
                    ? t('scheduler.editor.promptDialog.titleProjectEdit')
                    : t('scheduler.editor.promptDialog.titleProjectCreate')
                  : isEdit
                    ? t('scheduler.editor.promptDialog.titleEdit')
                    : t('scheduler.editor.promptDialog.titleCreate')}
              </Dialog.Title>
              <p className="text-sm leading-[1.43] text-[var(--cmd-palette-item-meta)]">
                {requestedByGhostName
                  ? t('scheduler.editor.promptDialog.subtitleFromGhost', {
                      name: requestedByGhostName,
                    })
                  : t('scheduler.editor.promptDialog.subtitle')}
              </p>
            </div>
            {!isEdit && !isProjectAutomationMode && (
              <SegmentedControl
                aria-label={t('scheduler.template.useTemplate')}
                value={isTemplateMode ? 'gallery' : 'form'}
                options={[
                  { value: 'form', label: t('scheduler.template.blank') },
                  { value: 'gallery', label: t('scheduler.template.useTemplate') },
                ]}
                onValueChange={(next) => {
                  if (next === 'form') {
                    setSelectedTemplate(null);
                    setParamValues({});
                    setPromptDirty(false);
                    reset(null);
                  }
                  setMode(next);
                }}
              />
            )}
            <button
              type="button"
              onClick={() => onOpenChange(false)}
              aria-label={t('scheduler.button.close')}
              disabled={submitBusy}
              className={cn(
                'flex h-8 w-8 shrink-0 items-center justify-center rounded-full',
                'text-[var(--cmd-palette-item-meta)] transition-colors dark:text-[var(--settings-section-desc)] hover:bg-[var(--confirm-btn-secondary-hover)] dark:hover:bg-[var(--confirm-btn-secondary-hover)]',
                'disabled:opacity-50',
              )}
            >
              <X size={16} />
            </button>
          </header>


          {!isEdit && !isProjectAutomationMode && mode === 'gallery' ? (
            <div
              inert={promptExpanded || undefined}
              className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable] px-6 pt-[18px] pb-5"
            >
              <TemplateGallery
                onSelect={applyTemplateToForm}
                selectedId={selectedTemplate?.id}
                deviceId={activeTargetDeviceId}
              />
            </div>
          ) : (
            <div ref={formScrollRef} onScroll={releaseUnusedScrollSpace}
              inert={promptExpanded || undefined}
              className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable]">
              <div ref={formContentRef} className="flex flex-col gap-3 px-6 py-3">
                {isTargetHostOffline && activeTargetDeviceName && (
                  <ErrorNotice
                    message={t('scheduler.editor.deviceOfflineWarning', {
                      device: activeTargetDeviceName,
                    })}
                  />
                )}
                {modelUnavailable && (
                  <ErrorNotice
                    message={t('scheduler.editor.validation.modelUnavailable', {
                      model: form.model,
                    })}
                  />
                )}
                {maybeTeammateSchedule && teammateModelReadError && <ErrorNotice message={teammateModelReadFailedText} />}
                {submitError && (
                  <ErrorNotice
                    message={t(`chat.remoteError.${parseAgentErrorCode(submitError)?.code}`)}
                    details={submitError}
                  />
                )}
                  <div data-schedule-form-fields className="flex flex-col gap-4">
                    {(selectableDevices.length > 0 || isRemoteHost) && (
                      <div className="flex items-center gap-2.5">
                        <span className={FIELD_LABEL}>
                          {t('scheduler.editor.fields.device')}
                        </span>
                        {!isEdit && !lockTargetDevice && !isProjectAutomationMode && selectableDevices.length > 0 ? (
                          <DeviceSwitcherPill
                            devices={selectableDevices}
                            value={activeTargetDeviceId}
                            onChange={(nextId) => handleSwitchTargetDevice(nextId)}
                            open={deviceSwitcherOpen}
                            onOpenChange={setDeviceSwitcherOpen}
                            disabled={submitBusy}
                          />
                        ) : (
                          <span
                            className={cn(
                              'inline-flex h-8 max-w-full items-center gap-2 rounded-full border border-[var(--border-default)]',
                              'bg-[var(--surface-chip)] px-3 text-xs font-medium text-[var(--text-primary)]',
                            )}
                          >
                            <DeviceIcon
                              deviceId={activeTargetDeviceId}
                              platform={activeRemoteDeviceMeta?.platform ?? null}
                              name={activeTargetDeviceName}
                              size={13}
                            />
                            <span className="truncate">
                              {activeTargetDeviceName ?? t('scheduler.devicePicker.thisComputer')}
                            </span>
                            {isTargetHostOffline && (
                              <span className="shrink-0 text-11 font-normal text-[var(--text-tertiary)]">
                                {t('scheduler.devicePicker.offline')}
                              </span>
                            )}
                          </span>
                        )}
                      </div>
                    )}
                    <div className="flex flex-col gap-2">
                      <label className="text-xs leading-[1.33] text-[var(--cmd-palette-item-meta)] dark:text-[var(--settings-section-desc)]">
                        {t('scheduler.editor.fields.title')}
                      </label>
                      <div className="flex h-11 items-center rounded-full border border-[var(--settings-input-border)] bg-[var(--settings-input-bg)] px-4">
                        <input
                          type="text"
                          value={form.name}
                          onChange={(e) => setField('name', e.target.value)}
                          placeholder={t('scheduler.editor.promptDialog.namePlaceholder')}
                          className={cn(
                            'w-full bg-transparent text-sm font-normal outline-none',
                            'text-[var(--settings-input-text)] placeholder-[var(--settings-input-placeholder)]',
                            'select-text',
                          )}
                        />
                      </div>
                    </div>

                    {selectedTemplate?.parameters && selectedTemplate.parameters.length > 0 && (
                      <TemplateParamForm
                        parameters={selectedTemplate.parameters}
                        values={paramValues}
                        onChange={setParamValues}
                      />
                    )}

                    <section
                      aria-label={t('scheduler.editor.layout.content')}
                      className="flex shrink-0 flex-col gap-3"
                    >
                      {!isProjectAutomationMode && (
                        <div className="flex items-center gap-2.5">
                          <span className={FIELD_LABEL}>
                            {t('scheduler.editor.executionMode.label')}
                          </span>
                          <SegmentedControl
                            aria-label={t('scheduler.editor.executionMode.label')}
                            value={form.executionMode ?? 'agent'}
                            onValueChange={(mode) => {
                              setField('executionMode', mode);
                              if (mode === 'agent') setField('lifecycle', 'oneshot');
                            }}
                            options={(['agent', 'script'] as const).map((mode) => ({
                              value: mode,
                              label: t(`scheduler.editor.executionMode.${mode}`),
                            }))}
                          />
                        </div>
                      )}

                      {!isProjectAutomationMode && (
                        <div className="flex flex-col gap-1.5">
                          <div className="flex items-center gap-2.5">
                            <span className={FIELD_LABEL}>
                              {t('scheduler.editor.lifecycle.label')}
                            </span>
                            <SegmentedControl
                              aria-label={t('scheduler.editor.lifecycle.label')}
                              value={form.lifecycle ?? 'oneshot'}
                              onValueChange={(next) => {
                                setField('lifecycle', next);
                                if (next === 'resident') setField('workspaceKind', 'project');
                              }}
                              options={[
                                { value: 'oneshot', label: t('scheduler.editor.lifecycle.oneshot') },
                                {
                                  value: 'resident',
                                  label: t('scheduler.editor.lifecycle.resident'),
                                  disabled: !isScriptMode,
                                  title: isScriptMode
                                    ? t('scheduler.editor.lifecycle.residentTitle')
                                    : t('scheduler.editor.lifecycle.residentRequiresScript'),
                                },
                              ]}
                            />
                          </div>
                          <p className="text-xs leading-[1.5] text-[var(--cmd-palette-item-meta)] dark:text-[var(--settings-section-desc)]">
                            {isResidentMode
                              ? t('scheduler.editor.lifecycle.residentHint')
                              : t('scheduler.editor.lifecycle.oneshotHint')}
                          </p>
                        </div>
                      )}

                      {!isScriptMode && (
                        <div className="flex shrink-0 flex-col gap-2">
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-xs leading-[1.33] text-[var(--cmd-palette-item-meta)] dark:text-[var(--settings-section-desc)]">
                              {t('scheduler.editor.fields.prompt')}
                            </span>
                            <Button
                              ref={promptExpandButtonRef}
                              variant="secondary"
                              tone="quiet"
                              size="xxs"
                              compact
                              type="button"
                              onClick={() => setPromptExpanded(true)}
                            >
                              <Maximize2 size={12} aria-hidden />
                              {t('scheduler.editor.promptDialog.expandPrompt')}
                            </Button>
                          </div>
                          <div className="flex h-[144px] flex-col overflow-hidden rounded-xl border border-[var(--settings-input-border)] bg-[var(--settings-input-bg)]">
                            <div className="min-h-0 flex-1 p-4">
                              {!promptExpanded && promptField('overflow-y-auto')}
                            </div>
                            <div className="flex min-h-[44px] shrink-0 items-center gap-0 border-t border-[var(--settings-input-border)] px-2.5 py-2">
                              <div className="flex min-w-0 flex-1 items-center gap-0">
                                {!hideWorkspaceFields && (
                                  <ProjectChip
                                    value={form.workingDir}
                                    workspaceKind={form.workspaceKind}
                                    onChange={(v) => setField('workingDir', v)}
                                    onChangeWorkspaceKind={(v) => {
                                      setField('workspaceKind', v);
                                      if (v === 'dialogue') setField('useWorktree', false);
                                    }}
                                    projectOptions={effectiveProjectOptions}
                                    deviceScope={remoteProjectScope}
                                    onRemoveRemoteProject={isRemoteHost ? remoteProjects.removeProject : undefined}
                                    disabled={isProjectAutomationMode || isTargetHostOffline}
                                    onChangeDestination={setDestination}
                                  />
                                )}
                                {!hideWorkspaceFields && form.workspaceKind === 'project' && (
                                  <>
                                    <div className="w-0.5 shrink-0" aria-hidden />
                                    <ScheduleSettingsButton
                                      cwd={form.workingDir || null}
                                      enabled={form.useWorktree}
                                      onEnabledChange={(v) => setField('useWorktree', v)}
                                    />
                                  </>
                                )}
                                <div className="min-w-0 flex-1" />
                                <ModelEffortChip
                                  disabled={(maybeTeammateSchedule && !teammateModelReady) || isTargetHostOffline}
                                  followModel={isTeammateSchedule ? {
                                    active: form.followTeammateModel === true && !form.model.trim(),
                                    label: t('scheduler.chips.model.followTeammate'),
                                    onFollow: () => {
                                      selectModelConfiguration(null);
                                      setField('followTeammateModel', true);
                                    },
                                  } : undefined}
                                  hostOnly={!!form.primaryHostKey}
                                  hostDeviceId={activeTargetDeviceId}
                                  onSelect={({
                                    engine,
                                    modelId,
                                    providerId,
                                    effort,
                                    fast,
                                    agentDevice,
                                  }) =>
                                    selectModelConfiguration({
                                      agentKind: engine === 'cc' ? 'claude-code' : engine,
                                      model: modelId,
                                      providerId,
                                      effort: (effort ?? '') as typeof form.effort,
                                      fastMode: fast,
                                      modelAgentDeviceId: agentDevice?.deviceId ?? '',
                                    })
                                  }
                                  onFollowSession={() =>
                                    selectModelConfiguration(
                                      null,
                                      boundSessionReference?.agentKind === 'cc'
                                        ? 'claude-code'
                                        : isPluginEngineKind(boundSessionReference?.agentKind)
                                          ? undefined
                                          : boundSessionReference?.agentKind,
                                    )
                                  }
                                  agentKind={form.agentKind}
                                  agentDeviceId={selectedAgentDeviceId ?? undefined}
                                  modelValue={form.model}
                                  onChangeModel={(v) => { setField('model', v); setField('followTeammateModel', false); setField('modelGroup', undefined); }}
                                  effortValue={form.effort}
                                  onChangeEffort={(v) => setField('effort', v)}
                                  followSession={isBound}
                                  providerId={form.providerId}
                                  onChangeProviderId={(v) => { setField('providerId', v); setField('modelGroup', undefined); }}
                                  onNavigateToProviders={() => navigate('/settings?tab=providers')}
                                  {...(schedulePluginEngines ? { pluginEngines: schedulePluginEngines } : {})}
                                  {...(scheduleModelGroups ? { modelGroups: scheduleModelGroups } : {})}
                                  fastMode={form.fastMode}
                                  onChangeFast={(v) => {
                                    setField('fastMode', v);
                                    if (form.model.trim())
                                      setField('modelAgentKind', form.agentKind);
                                  }}
                                />
                                <div className="w-1.5 shrink-0" aria-hidden />
                                <VoiceInputButton
                                  {...promptVoice.buttonProps}
                                  testId="schedule-prompt-voice"
                                  tipSide="top"
                                />
                              </div>
                            </div>
                          </div>
                          <FieldVoiceInputNotice
                            {...promptVoice.noticeProps}
                          />
                          {isRemoteHost && !hideWorkspaceFields && form.workspaceKind === 'project' && !isProjectAutomationMode && (
                            <div className="flex items-center gap-2">
                              <input
                                type="text"
                                value={form.workingDir}
                                onChange={(e) => setField('workingDir', e.target.value)}
                                placeholder={t('scheduler.editor.remoteWorkingDirPlaceholder')}
                                spellCheck={false}
                                className={cn(
                                  'h-9 min-w-0 flex-1 rounded-xl border border-[var(--settings-input-border)] bg-[var(--settings-input-bg)] px-3',
                                  'font-mono text-xs text-[var(--settings-input-text)] placeholder-[var(--settings-input-placeholder)] outline-none',
                                  'focus:border-[var(--confirm-btn-secondary-border)]',
                                )}
                              />
                            </div>
                          )}
                          {isBound && (form.model.trim() !== '' || !!pluginEngineChoice) && (
                            <p className="px-1 text-11 leading-[1.4] text-[var(--cmd-palette-item-meta)]">
                              {t('scheduler.editor.runSession.switchModelHint')}
                            </p>
                          )}
                        </div>
                      )}
                      {isScriptMode && (
                        <div className="flex flex-col gap-3 rounded-xl border border-[var(--settings-input-border)] bg-[var(--settings-input-bg)] p-4">
                          <div className="flex gap-2 rounded-xl border border-[var(--settings-input-border)] bg-[var(--cmd-palette-bg)] p-3">
                            <Info
                              className="mt-0.5 h-4 w-4 shrink-0 text-[var(--cmd-palette-item-meta)]"
                              aria-hidden="true"
                            />
                            <div className="min-w-0 text-xs leading-[1.5] text-[var(--cmd-palette-item-meta)] dark:text-[var(--settings-section-desc)]">
                              <p>
                                {isResidentMode
                                  ? t('scheduler.editor.script.residentProtocolSummary')
                                  : t('scheduler.editor.script.protocolSummary')}
                              </p>
                              <p className="mt-1">
                                {t('scheduler.editor.script.protocolCapabilities')}
                              </p>
                              <details className="mt-2">
                                <summary className="w-fit cursor-pointer select-none text-[var(--settings-btn-secondary-text)] hover:text-[var(--msg-assistant-text)]">
                                  {t('scheduler.editor.script.protocolExample')}
                                </summary>
                                <pre className="mt-2 overflow-x-auto rounded-xl border border-[var(--settings-input-border)] bg-[var(--settings-input-bg)] p-3 font-mono text-11 leading-[1.5] text-[var(--settings-input-text)]">
                                  <code>
                                    {isResidentMode
                                      ? SCRIPT_PROTOCOL_RESIDENT_PYTHON_EXAMPLE
                                      : SCRIPT_PROTOCOL_PYTHON_EXAMPLE}
                                  </code>
                                </pre>
                              </details>
                            </div>
                          </div>
                          <label className="text-xs text-[var(--cmd-palette-item-meta)] dark:text-[var(--settings-section-desc)]">
                            {t('scheduler.editor.script.command')}
                          </label>
                          <input
                            type="text"
                            value={form.scriptCommand ?? ''}
                            onChange={(e) => setField('scriptCommand', e.target.value)}
                            placeholder={t('scheduler.editor.script.commandPlaceholder')}
                            className="h-10 rounded-full border border-[var(--settings-input-border)] bg-transparent px-4 text-sm text-[var(--settings-input-text)] outline-none"
                          />
                          <div className="flex items-center gap-2">
                            <span className="text-xs text-[var(--cmd-palette-item-meta)] dark:text-[var(--settings-section-desc)]">
                              {t('scheduler.editor.script.project')}
                            </span>
                            <ProjectChip
                              value={form.workingDir}
                              workspaceKind="project"
                              allowDialogue={!isResidentMode}
                              onChange={(value) => setField('workingDir', value)}
                              onChangeWorkspaceKind={() => undefined}
                              projectOptions={projectOptions}
                              deviceScope={remoteProjectScope}
                              onRemoveRemoteProject={isRemoteHost ? remoteProjects.removeProject : undefined}
                              disabled={isProjectAutomationMode || isTargetHostOffline}
                              onChangeDestination={() => undefined}
                            />
                          </div>
                          {isRemoteHost && !isProjectAutomationMode && (
                            <input
                              type="text"
                              value={form.workingDir}
                              onChange={(e) => setField('workingDir', e.target.value)}
                              placeholder={t('scheduler.editor.remoteWorkingDirPlaceholder')}
                              spellCheck={false}
                              className="h-9 rounded-xl border border-[var(--settings-input-border)] bg-transparent px-3 font-mono text-xs text-[var(--settings-input-text)] placeholder-[var(--settings-input-placeholder)] outline-none"
                            />
                          )}
                          <label className="text-xs text-[var(--cmd-palette-item-meta)] dark:text-[var(--settings-section-desc)]">
                            {t('scheduler.editor.script.timeout')}
                          </label>
                          <input
                            type="number"
                            min="1"
                            value={form.scriptTimeoutSec ?? ''}
                            onChange={(e) => setField('scriptTimeoutSec', e.target.value)}
                            placeholder={t('scheduler.editor.script.timeoutPlaceholder')}
                            className="h-10 rounded-full border border-[var(--settings-input-border)] bg-transparent px-4 text-sm text-[var(--settings-input-text)] outline-none"
                          />
                          <label className="text-xs text-[var(--cmd-palette-item-meta)] dark:text-[var(--settings-section-desc)]">
                            {t('scheduler.editor.script.capabilitiesLabel')}
                          </label>
                          <ScriptCapabilityMultiSelect
                            value={form.scriptCapabilities ?? []}
                            onChange={(next) => setField('scriptCapabilities', next)}
                            deviceId={activeTargetDeviceId}
                          />
                          {isResidentMode && (
                            <div className="flex flex-col gap-2 border-t border-[var(--settings-input-border)] pt-3">
                              <p className="text-xs leading-[1.5] text-[var(--cmd-palette-item-meta)] dark:text-[var(--settings-section-desc)]">
                                {t('scheduler.editor.lifecycle.heartbeatHint')}
                              </p>
                              <div className="flex flex-wrap items-end gap-3">
                                <label className="flex flex-col gap-1 text-xs text-[var(--cmd-palette-item-meta)] dark:text-[var(--settings-section-desc)]">
                                  {t('scheduler.editor.lifecycle.heartbeatInterval')}
                                  <input
                                    type="number"
                                    min="1"
                                    value={form.residentHeartbeatSec ?? ''}
                                    onChange={(e) => setField('residentHeartbeatSec', e.target.value)}
                                    placeholder="10"
                                    className="h-10 w-32 rounded-full border border-[var(--settings-input-border)] bg-transparent px-4 text-sm text-[var(--settings-input-text)] outline-none"
                                  />
                                </label>
                                <label className="flex flex-col gap-1 text-xs text-[var(--cmd-palette-item-meta)] dark:text-[var(--settings-section-desc)]">
                                  {t('scheduler.editor.lifecycle.heartbeatTimeout')}
                                  <input
                                    type="number"
                                    min="1"
                                    value={form.residentHeartbeatTimeoutSec ?? ''}
                                    onChange={(e) => setField('residentHeartbeatTimeoutSec', e.target.value)}
                                    placeholder="60"
                                    className="h-10 w-32 rounded-full border border-[var(--settings-input-border)] bg-transparent px-4 text-sm text-[var(--settings-input-text)] outline-none"
                                  />
                                </label>
                              </div>
                            </div>
                          )}
                        </div>
                      )}
                      {!isScriptMode && (
                        <div className="flex flex-wrap items-start gap-2.5">
                          <span className={cn(FIELD_LABEL, 'flex min-h-[34px] items-center')}>
                            {t('scheduler.editor.runSession.label')}
                          </span>
                          <div className="min-w-0 flex-1">
                      {!isScriptMode && (
                        <div className="flex flex-col gap-2.5">
                          <div className="flex flex-wrap items-center gap-2.5">
                            <SegmentedControl
                              aria-label={t('scheduler.editor.runSession.label')}
                              value={runMode}
                              onValueChange={setRunMode}
                              options={(
                                [
                                  'fresh',
                                  'persistent',
                                  ...(isProjectAutomationMode ? [] : ['bound' as const]),
                                ] as RunMode[]
                              ).map((mode) => ({
                                value: mode,
                                label: t(`scheduler.editor.runSession.${mode}`),
                              }))}
                            />
                          </div>
                          {runMode === 'bound' && (
                            <ThreadPickerInline
                              value={form.targetSessionId}
                              onSelect={selectBoundSession}
                              onOpen={(id) => void openReferencedSession(id)}
                              reference={boundSessionReference}
                              deviceId={activeTargetDeviceId}
                            />
                          )}
                          {runMode === 'persistent' && isBound && (
                            <BoundSessionCard
                              sessionId={form.targetSessionId}
                              onUnbind={
                                isProjectAutomationMode ? undefined : () => setRunMode('fresh')
                              }
                              onOpen={() => void openReferencedSession(form.targetSessionId)}
                              reference={boundSessionReference}
                            />
                          )}
                        </div>
                      )}
                          </div>
                        </div>
                      )}
                    </section>
                    {isResidentMode && (
                      <p className="text-xs leading-[1.5] text-[var(--cmd-palette-item-meta)] dark:text-[var(--settings-section-desc)]">
                        {t('scheduler.editor.lifecycle.triggerCollapsed')}
                      </p>
                    )}
                    <section
                      aria-label={t('scheduler.editor.trigger.label')}
                      hidden={isResidentMode}
                      className="flex shrink-0 flex-col gap-3 border-t border-[var(--border-default)] pt-4"
                    >
                      <div className="flex flex-wrap items-center gap-2.5">
                        <span className={FIELD_LABEL}>
                          {t('scheduler.editor.trigger.label')}
                        </span>
                        <SegmentedControl
                          aria-label={t('scheduler.editor.trigger.label')}
                          value={triggerMode}
                          onValueChange={(mode) => {
                            if (mode === triggerMode) return;
                            preserveTriggerScrollPosition();
                            if (mode === 'webhook' && !webhookReceiverReady && !pluginEventsAvailable) {
                              enterGithubItemPending();
                            } else {
                              if (form.prEnabled) setField('prEnabled', false);
                              setField('webhookEnabled', mode === 'webhook');
                              if (mode === 'webhook' && !webhookReceiverReady && form.webhookPreset !== 'plugin') {
                                setField('webhookPreset', 'plugin');
                              }
                            }
                            setField('manual', mode !== 'automatic');
                            setField('recurring', mode !== 'manually');
                          }}
                          options={[
                            { value: 'automatic', label: t('scheduler.editor.trigger.timed') },
                            { value: 'manually', label: t('scheduler.editor.fields.manually') },
                            ...(!isProjectAutomationMode || eventMode ? [{ value: 'webhook', label: t('scheduler.editor.trigger.event') }] : []),
                          ]}
                        />
                        {triggerMode === 'automatic' && (
                          <>
                            <ScheduleChip
                              cronExpr={form.cronExpr}
                              intervalMs={form.intervalMs}
                              onChangeSchedule={(value) => {
                                setField('cronExpr', value.cronExpr);
                                setField('intervalMs', value.intervalMs);
                              }}
                            />
                            {!form.webhookEnabled && (
                              <label
                                className={cn(
                                  'inline-flex h-[34px] cursor-pointer items-center gap-2 rounded-full px-1.5',
                                  'text-13 leading-none text-[var(--settings-btn-secondary-text)]',
                                  'transition-colors hover:bg-[var(--surface-hover)]',
                                )}
                              >
                                <Checkbox
                                  checked={!form.recurring}
                                  onChange={() => setField('recurring', !form.recurring)}
                                />
                                {t('scheduler.editor.fields.once')}
                              </label>
                            )}
                          </>
                        )}
                        {(!form.manual || form.deadline) && (
                          <Popover>
                            <PopoverTrigger asChild>
                              <Button
                                type="button"
                                variant="secondary"
                                tone="quiet"
                                size="sm"
                                className="ml-auto shrink-0 gap-2"
                                aria-label={t('scheduler.deadline.label')}
                                title={t('scheduler.deadline.label')}
                              >
                                <CalendarClock size={14} aria-hidden />
                                {form.deadline
                                  ? form.deadline.replace('T', ' ')
                                  : t('scheduler.deadline.label')}
                              </Button>
                            </PopoverTrigger>
                            <PopoverContent
                              align="end"
                              sideOffset={8}
                              collisionPadding={16}
                              className="w-[320px] max-w-[calc(100vw-32px)]"
                            >
                              <FormField
                                label={t('scheduler.deadline.label')}
                                hint={t('scheduler.deadline.hint', {
                                  timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
                                })}
                                labelAction={
                                  form.deadline ? (
                                    <Button
                                      type="button"
                                      variant="secondary"
                                      tone="quiet"
                                      size="sm"
                                      onClick={() => setField('deadline', '')}
                                    >
                                      {t('scheduler.deadline.clear')}
                                    </Button>
                                  ) : undefined
                                }
                              >
                                {(control) => (
                                  <Input
                                    {...control}
                                    type="datetime-local"
                                    value={form.deadline ?? ''}
                                    onChange={(value) => setField('deadline', value)}
                                  />
                                )}
                              </FormField>
                            </PopoverContent>
                          </Popover>
                        )}
                      </div>
                      {webhookSettingsVisible && webhookReceiverReady && form.webhookPreset !== 'github-app' && form.webhookPreset !== 'plugin'
                        && form.webhookPreset !== 'gitlab-plugin' && form.webhookPreset !== 'gitlab-mr-poll'
                        && (!itemScope || (gitlabItemScope && !gitlabMrItem && form.gitlabItemNumber !== undefined))
                        && <WebhookAccountManager allowOpenSchedule={false} />}
                      {eventMode && (webhookSettingsVisible || itemScope) && (
                          <WebhookSourceFields
                            preset={githubItemScope ? (form.githubItemNumber !== undefined ? 'github-app' : 'github-item')
                              : gitlabItemScope ? (prIsGitlab || form.webhookPreset === 'gitlab-mr-poll' ? 'gitlab-mr-poll'
                                : form.gitlabItemNumber !== undefined ? form.webhookPreset ?? 'gitlab' : 'gitlab-item')
                              : form.webhookPreset ?? DEFAULT_SCHEDULE_WEBHOOK_PRESET}
                            itemScope={itemScope}
                            gitlabMrItem={gitlabMrItem}
                            itemNeedsConnection={gitlabItemScope && (prIsGitlab || form.webhookPreset === 'gitlab-mr-poll' || form.gitlabItemNumber !== undefined)}
                            onConnectionChange={(value) => {
                              if (gitlabItemScope && gitlabMrItem) {
                                if (value === 'gitlab-mr-poll') {
                                  if (form.gitlabItemHost && form.gitlabItemProject && form.gitlabItemNumber !== undefined) {
                                    setField('prEnabled', true);
                                    setField('webhookEnabled', false);
                                    setField('prUrl', gitlabItemUrl({
                                      host: form.gitlabItemHost,
                                      project: form.gitlabItemProject,
                                      number: form.gitlabItemNumber,
                                      kind: 'mr',
                                    }));
                                    setField('webhookPreset', 'gitlab-mr-poll');
                                    if (form.manual) {
                                      setField('manual', false);
                                      setField('recurring', true);
                                      setField('cronExpr', '*/10 * * * *');
                                      setField('intervalMs', undefined);
                                    }
                                  } else {
                                    setField('prEnabled', false);
                                    setField('webhookEnabled', true);
                                    setField('gitlabItemNumber', undefined);
                                    setField('webhookPreset', 'gitlab-mr-poll');
                                  }
                                } else {
                                  if (form.prEnabled) setField('prEnabled', false);
                                  setField('webhookEnabled', true);
                                  chooseWebhookPreset(value);
                                }
                                return;
                              }
                              if (gitlabItemScope && form.gitlabItemNumber !== undefined) chooseWebhookPreset(value);
                              else {
                                leaveItemScope();
                                chooseWebhookPreset(value);
                              }
                            }}
                            signed={form.webhookSigned !== false}
                            formatText={form.webhookFormat ?? ''}
                            events={form.webhookEvents ?? ''}
                            repositories={form.webhookRepositories ?? ''}
                            onRepositoriesChange={(value) => setField('webhookRepositories', value)}
                            onEventsChange={(value) => setField('webhookEvents', value)}
                            onPresetChange={(value) => {
                              if (value === 'github-item') {
                                if (!githubItemScope) enterGithubItemPending();
                                return;
                              }
                              if (value === 'gitlab-item') {
                                if (!gitlabItemScope) enterGitlabItemPending();
                                return;
                              }
                              leaveItemScope();
                              if (value === 'custom' && !form.webhookFormat?.trim()) {
                                const current = form.webhookPreset ?? DEFAULT_SCHEDULE_WEBHOOK_PRESET;
                                const format = resolveScheduleWebhookFormat(
                                  scheduleWebhookPreset(current)
                                    ? { preset: current as ScheduleWebhookPresetId, signed: form.webhookSigned !== false }
                                    : undefined,
                                );
                                setField('webhookFormat', JSON.stringify(format, null, 2));
                              }
                              chooseWebhookPreset(value);
                            }}
                            onSignedChange={(value) => setField('webhookSigned', value)}
                            onFormatChange={(value) => setField('webhookFormat', value)}
                            pluginSources={form.webhookPluginSources ?? []}
                            pluginCandidates={pluginEventCandidates}
                            onPluginSourcesChange={(value) => setField('webhookPluginSources', value)}
                            addressSourcesAvailable={webhookReceiverReady}
                            gitlabPluginAvailable={!!gitlabPluginCandidate}
                            gitlabPluginFields={
                              <GitlabPluginProjectFields
                                project={form.gitlabPluginProject ?? ''}
                                events={form.gitlabPluginEvents ?? []}
                                candidate={gitlabPluginCandidate}
                                onProjectChange={(value) => setField('gitlabPluginProject', value)}
                                onEventsChange={(value) => setField('gitlabPluginEvents', value)}
                              />
                            }
                            itemFields={gitlabItemScope ? (
                              <GitlabItemFields
                                text={form.gitlabItem ?? ''}
                                known={form.gitlabItemProject ? { host: form.gitlabItemHost, project: form.gitlabItemProject } : undefined}
                                prChange={form.prChange ?? 'any'}
                                issueChange={form.gitlabIssueChange}
                                addressAvailable={webhookReceiverReady || !!gitlabPluginCandidate}
                                viaPlugin={!prIsGitlab && form.webhookPreset === 'gitlab-plugin'}
                                mrCanOmitHost={!!gitlabPluginCandidate && !prIsGitlab && form.webhookPreset !== 'gitlab-mr-poll'}
                                pluginIssueChange={form.gitlabPluginIssueChange}
                                onPluginIssueChange={(value) => setField('gitlabPluginIssueChange', value)}
                                applied={prIsGitlab || form.gitlabItemNumber !== undefined}
                                onTextChange={(value) => setField('gitlabItem', value)}
                                onResolved={(item) => {
                                  setField('gitlabItemProject', item.project);
                                  setField('gitlabItemHost', item.host);
                                  setField('gitlabItemKind', item.kind);
                                  if (item.kind === 'mr') {
                                    const usePlugin = !!gitlabPluginCandidate && !prIsGitlab && form.webhookPreset !== 'gitlab-mr-poll';
                                    if (usePlugin) {
                                      if (form.prEnabled) setField('prEnabled', false);
                                      setField('webhookEnabled', true);
                                      chooseWebhookPreset('gitlab-plugin');
                                      setField('gitlabItemNumber', item.number);
                                      return;
                                    }
                                    if (item.host) {
                                      setField('prEnabled', true);
                                      setField('webhookEnabled', false);
                                      setField('prUrl', gitlabItemUrl({ ...item, host: item.host }));
                                      setField('gitlabItemNumber', item.number);
                                      setField('webhookPreset', 'gitlab-mr-poll');
                                      if (form.manual) {
                                        setField('manual', false);
                                        setField('recurring', true);
                                        setField('cronExpr', '*/10 * * * *');
                                        setField('intervalMs', undefined);
                                      }
                                    }
                                    return;
                                  }
                                  if (form.prEnabled) setField('prEnabled', false);
                                  setField('webhookEnabled', true);
                                  const keep = form.webhookPreset === 'gitlab' || form.webhookPreset === 'gitlab-token'
                                    || form.webhookPreset === 'gitlab-plugin' ? form.webhookPreset : null;
                                  chooseWebhookPreset(keep ?? (gitlabPluginCandidate ? 'gitlab-plugin' : 'gitlab'));
                                  setField('gitlabItemNumber', item.number);
                                  if (!form.gitlabIssueChange) setField('gitlabIssueChange', 'any');
                                  if (!form.gitlabPluginIssueChange) setField('gitlabPluginIssueChange', 'any');
                                }}
                                onUnresolved={() => {
                                  if (gitlabMrItem && form.webhookPreset === 'gitlab-mr-poll') {
                                    if (form.prEnabled) setField('prEnabled', false);
                                    setField('webhookEnabled', true);
                                    setField('gitlabItemNumber', undefined);
                                    return;
                                  }
                                  enterGitlabItemPending();
                                }}
                                onPrChange={(value) => setField('prChange', value)}
                                onIssueChange={(value) => setField('gitlabIssueChange', value)}
                              />
                            ) : (
                              <GithubItemFields
                                text={form.githubItem ?? ''}
                                defaultRepository={githubItemDefaultRepository}
                                kind={form.prEnabled ? 'pr' : form.githubItemNumber !== undefined ? 'issue' : undefined}
                                prChange={form.prChange ?? 'any'}
                                issueChange={form.issueChange}
                                appEventsAvailable={webhookReceiverReady}
                                timedCheck={!form.manual}
                                onTextChange={(value) => setField('githubItem', value)}
                                onResolved={(item, kind) => {
                                  setField('githubItemRepository', item.repository);
                                  if (kind === 'pr') {
                                    setField('prEnabled', true);
                                    setField('webhookEnabled', false);
                                    setField('prUrl', githubItemUrl(item, 'pr'));
                                    setField('githubItemNumber', undefined);
                                    setField('webhookPreset', 'github-item');
                                    return;
                                  }
                                  if (form.prEnabled) setField('prEnabled', false);
                                  setField('webhookEnabled', true);
                                  setField('webhookPreset', 'github-app');
                                  setField('githubItemNumber', item.number);
                                  if (!form.issueChange) setField('issueChange', 'any');
                                }}
                                onUnresolved={enterGithubItemPending}
                                onPrChange={(value) => setField('prChange', value)}
                                onIssueChange={(value) => setField('issueChange', value)}
                              />
                            )}
                          />
                      )}
                      {eventMode && (
                        <div className="flex flex-wrap items-center gap-2.5">
                          <label className="flex min-h-[34px] items-center gap-2 text-13 text-[var(--text-primary)]">
                            <Checkbox checked={!form.manual} onChange={event => {
                              const enabled = event.currentTarget.checked;
                              setField('manual', !enabled);
                              if (enabled) setField('recurring', true);
                            }} />
                            {t('scheduler.prTrigger.timed')}
                          </label>
                          {!form.manual && <ScheduleChip cronExpr={form.cronExpr} intervalMs={form.intervalMs}
                            onChangeSchedule={value => { setField('cronExpr', value.cronExpr); setField('intervalMs', value.intervalMs); }} />}
                        </div>
                      )}
                      {eventMode && form.prEnabled && form.prUrl && isGithubPrTriggerUrl(form.prUrl)
                        && (form.prChange ?? 'any') !== 'any' && buildPreRunHook(form) && (
                        <p className="text-12 leading-relaxed text-[var(--text-secondary)]">
                          {t(form.manual ? 'scheduler.prTrigger.githubHookEventHint' : 'scheduler.prTrigger.githubHookTimedHint')}
                        </p>
                      )}
                      {!isScriptMode && (
                        <div className="flex flex-wrap items-start gap-2.5">
                          <span className={cn(FIELD_LABEL, 'flex min-h-[34px] items-center')}>
                            {t('scheduler.editor.preRunHook.label')}
                          </span>
                          <div className="min-w-0 flex-1">
                      {!isScriptMode && (
                        <div className="flex flex-col gap-2">
                          <div className="flex flex-wrap items-center gap-2.5">
                            <label
                              className={cn(
                                'inline-flex h-[34px] cursor-pointer items-center gap-2 rounded-full px-1.5',
                                'text-13 leading-none text-[var(--settings-btn-secondary-text)]',
                                'transition-colors hover:bg-[var(--surface-hover)]',
                              )}
                            >
                              <Checkbox
                                checked={form.preRunHookEnabled}
                                onChange={() => {
                                  setHookTestResult(null);
                                  setField('preRunHookEnabled', !form.preRunHookEnabled);
                                }}
                              />
                              {t('scheduler.editor.preRunHook.enable')}
                            </label>
                            <Tip
                              text={t(
                                usePluginSource
                                  ? 'scheduler.editor.preRunPlugin.tooltip'
                                  : 'scheduler.editor.preRunHook.tooltip',
                              )}
                              side="top"
                              contentClassName="z-modal-popover-nested"
                            >
                              <span
                                tabIndex={0}
                                className={cn(
                                  'inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full',
                                  'text-[var(--cmd-palette-item-meta)] outline-none transition-colors',
                                  'hover:bg-[var(--surface-hover)] hover:text-[var(--msg-assistant-text)]',
                                  'focus:bg-[var(--surface-hover)] focus:text-[var(--msg-assistant-text)]',
                                )}
                                aria-label={t('scheduler.editor.preRunHook.infoAria')}
                              >
                                <Info size={13} />
                              </span>
                            </Tip>
                            {form.preRunHookEnabled && !isProjectAutomationMode && (
                              <SegmentedControl
                                aria-label={t('scheduler.editor.preRunPlugin.sourceLabel')}
                                value={form.preRunSource}
                                options={(['script', 'plugin'] as const).map((source) => ({
                                  value: source,
                                  label: t(`scheduler.editor.preRunPlugin.source.${source}`),
                                }))}
                                onValueChange={(source) => {
                                  setHookTestResult(null);
                                  setField('preRunSource', source);
                                }}
                              />
                            )}
                            {form.preRunHookEnabled && !usePluginSource && (
                              <span className="w-full text-xs leading-relaxed text-[var(--cmd-palette-item-meta)] dark:text-[var(--settings-section-desc)]">
                                {t('scheduler.editor.preRunHook.protocol')}
                              </span>
                            )}
                          </div>
                          {form.preRunHookEnabled && usePluginSource && (
                            <PreRunPluginFields
                              point="will-schedule-run"
                              pluginId={form.preRunPluginId}
                              onFailure={form.preRunPluginOnFailure}
                              onPluginChange={setPreRunPluginId}
                              onFailureChange={(action) =>
                                setField('preRunPluginOnFailure', action)
                              }
                            />
                          )}
                          {form.preRunHookEnabled && !usePluginSource && (
                            <>
                              <div className="flex items-center gap-2">
                                <input
                                  value={form.preRunHookCommand}
                                  onChange={(e) => {
                                    setHookTestResult(null);
                                    setHookGenPath(null);
                                    setField('preRunHookCommand', e.target.value);
                                  }}
                                  onDragOver={(e) => {
                                    if (isRemoteHost) return;
                                    e.preventDefault();
                                    setHookDragOver(true);
                                  }}
                                  onDragLeave={() => setHookDragOver(false)}
                                  onDrop={(e) => {
                                    if (isRemoteHost) return;
                                    e.preventDefault();
                                    setHookDragOver(false);
                                    const file = e.dataTransfer.files[0];
                                    if (!file) return;
                                    try {
                                      applyHookScriptFile(window.electronAPI.getFilePath(file));
                                    } catch (err) {
                                      showHookErrorToast(err, t);
                                    }
                                  }}
                                  placeholder={t('scheduler.editor.preRunHook.commandPlaceholder')}
                                  spellCheck={false}
                                  className={cn(
                                    'h-[38px] min-w-0 flex-1 rounded-xl border bg-[var(--settings-input-bg)] px-3.5',
                                    'font-mono text-xs text-[var(--settings-input-text)] placeholder-[var(--settings-input-placeholder)]',
                                    'outline-none transition-colors focus:border-[var(--confirm-btn-secondary-border)]',
                                    hookDragOver
                                      ? 'border-[var(--confirm-btn-secondary-border)] bg-[var(--chat-input-chip-bg)]'
                                      : 'border-[var(--settings-input-border)]',
                                  )}
                                />
                                {!isRemoteHost && (
                                  <button
                                    type="button"
                                    onClick={() => void browseHookScript()}
                                    title={t('scheduler.editor.preRunHook.browse')}
                                    aria-label={t('scheduler.editor.preRunHook.browse')}
                                    className={cn(
                                      'inline-flex h-[38px] w-[38px] shrink-0 items-center justify-center rounded-full border border-[var(--settings-input-border)]',
                                      'text-[var(--settings-btn-secondary-text)] transition-colors',
                                      'hover:bg-[var(--surface-hover)] focus:outline-none',
                                    )}
                                  >
                                    <FolderOpen size={14} aria-hidden />
                                  </button>
                                )}
                                <Button
                                  variant={hookGenOpen ? 'primary' : 'secondary'}
                                  size="lg"
                                  compact
                                  type="button"
                                  disabled={isRemoteHost}
                                  title={
                                    isRemoteHost
                                      ? t('scheduler.editor.preRunHook.remoteTestDisabled')
                                      : undefined
                                  }
                                  onClick={() => {
                                    setHookGenOpen((v) => !v);
                                    setHookGenPath(null);
                                    setHookGenFailure(null);
                                  }}
                                  aria-expanded={hookGenOpen}
                                >
                                  <Sparkles size={12} aria-hidden />
                                  {form.preRunHookCommand.trim()
                                    ? t('scheduler.editor.preRunHook.aiModify')
                                    : t('scheduler.editor.preRunHook.aiCreate')}
                                </Button>
                                <Button
                                  variant="secondary"
                                  size="lg"
                                  loading={hookTesting}
                                  type="button"
                                  onClick={() => void runHookTest()}
                                  disabled={isRemoteHost || hookTesting || !form.preRunHookCommand.trim()}
                                  title={
                                    isRemoteHost
                                      ? t('scheduler.editor.preRunHook.remoteTestDisabled')
                                      : undefined
                                  }
                                  className="shrink-0"
                                >
                                  <Play size={12} aria-hidden />
                                  {t('scheduler.editor.preRunHook.test')}
                                </Button>
                              </div>
                              {isRemoteHost && (
                                <p className="text-11 leading-[1.4] text-[var(--text-tertiary)]">
                                  {t('scheduler.editor.preRunHook.remoteTestDisabled')}
                                </p>
                              )}
                              {hookGenOpen && (
                                <div className="flex flex-col gap-2 rounded-xl border border-[var(--settings-input-border)] bg-[var(--settings-input-bg)] p-3">
                                  <textarea
                                    ref={hookGenInputRef}
                                    value={hookVoice.displayText}
                                    readOnly={hookVoice.isBusy}
                                    onChange={(e) => setHookGenDesc(e.target.value)}
                                    placeholder={t('scheduler.editor.preRunHook.aiPlaceholder')}
                                    rows={2}
                                    autoFocus
                                    className={cn(
                                      'w-full resize-none bg-transparent text-13 leading-[1.5] outline-none',
                                      'text-[var(--settings-input-text)] placeholder-[var(--settings-input-placeholder)]',
                                    )}
                                  />
                                  <FieldVoiceInputNotice
                                    {...hookVoice.noticeProps}
                                  />
                                  {hookGenFailure && (
                                    <ErrorNotice
                                      role="alert"
                                      message={t(
                                        `scheduler.editor.preRunHook.aiFailure.${hookGenFailure.reason}`,
                                      )}
                                    >
                                      {hookGenFailure.attempts.length > 0 && (
                                        <div className="mt-2">
                                          <p className="text-11 text-[var(--text-secondary)]">
                                            {t(
                                              'scheduler.editor.preRunHook.aiFailure.checkedCandidates',
                                            )}
                                          </p>
                                          <ul className="mt-1 space-y-0.5 text-11 leading-[1.4] text-[var(--text-secondary)]">
                                            {hookGenFailure.attempts.map((attempt, index) => (
                                              <li
                                                key={`${attempt.providerId}:${attempt.model}:${index}`}
                                              >
                                                <span className="font-mono">
                                                  {attempt.providerId} · {attempt.model}
                                                </span>
                                                {' — '}
                                                {t(
                                                  `scheduler.editor.preRunHook.aiFailure.attemptReason.${UTILITY_ATTEMPT_REASON_KEY[attempt.reason]}`,
                                                  attempt.reason === 'http_error'
                                                    ? { status: attempt.httpStatus ?? '?' }
                                                    : undefined,
                                                )}
                                              </li>
                                            ))}
                                          </ul>
                                        </div>
                                      )}
                                      <Button
                                        variant="secondary"
                                        size="sm"
                                        compact
                                        type="button"
                                        onClick={() => {
                                          onOpenChange(false);
                                          navigate('/settings?tab=providers');
                                        }}
                                        className="mt-2 select-none"
                                      >
                                        {t('scheduler.editor.preRunHook.aiFailure.openProviders')}
                                      </Button>
                                    </ErrorNotice>
                                  )}
                                  <div className="flex items-center justify-end gap-2">
                                    <VoiceInputButton
                                      {...hookVoice.buttonProps}
                                      testId="schedule-hook-gen-voice"
                                      tipSide="top"
                                    />
                                    <Button
                                      variant="secondary"
                                      size="md"
                                      tone="quiet"
                                      compact
                                      type="button"
                                      onClick={() => {
                                        setHookGenOpen(false);
                                        setHookGenDesc('');
                                        setHookGenFailure(null);
                                      }}
                                      disabled={hookGenerating || stoppingHookVoice}
                                    >
                                      {t('scheduler.editor.preRunHook.aiCancel')}
                                    </Button>
                                    <Button
                                      variant="cta"
                                      size="md"
                                      compact
                                      loading={hookGenerating || stoppingHookVoice}
                                      type="button"
                                      onClick={() => void runHookGenerate()}
                                      disabled={hookGenerating || stoppingHookVoice || !hookVoice.displayText.trim()}
                                    >
                                      {hookGenerating && (
                                        <span
                                          aria-hidden
                                          className="inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-current"
                                        />
                                      )}
                                      {t('scheduler.editor.preRunHook.aiGenerate')}
                                    </Button>
                                  </div>
                                </div>
                              )}
                              {hookGenPath && (
                                <span className="truncate font-mono text-11 text-[var(--cmd-palette-item-meta)]">
                                  {t('scheduler.editor.preRunHook.aiDone', { path: hookGenPath })}
                                </span>
                              )}
                              {hookTestResult && (
                                <div className="flex flex-wrap items-center gap-2 rounded-lg bg-[var(--chat-input-chip-bg)] px-3 py-2 dark:bg-[var(--cmd-palette-bg)]">
                                  <span className="text-xs text-[var(--settings-btn-secondary-text)]">
                                    {hookTestResult.status === 'timed_out'
                                      ? t('scheduler.editor.preRunHook.resultTimeout')
                                      : hookTestResult.status === 'skipped'
                                        ? t('scheduler.editor.preRunHook.resultSkip', {
                                            ms: hookTestResult.durationMs,
                                          })
                                        : hookTestResult.status === 'passed'
                                          ? t('scheduler.editor.preRunHook.resultRun', {
                                              code: hookTestResult.exitCode ?? 0,
                                              ms: hookTestResult.durationMs,
                                            })
                                          : t('scheduler.editor.preRunHook.resultError', {
                                              error:
                                                hookTestResult.error ??
                                                `exit ${hookTestResult.exitCode ?? '?'}`,
                                            })}
                                  </span>
                                  {(hookTestResult.stdout.trim() ||
                                    hookTestResult.stderr.trim()) && (
                                    <span className="min-w-0 flex-1 truncate font-mono text-11 text-[var(--cmd-palette-item-meta)]">
                                      {
                                        (
                                          hookTestResult.stdout.trim() ||
                                          hookTestResult.stderr.trim()
                                        ).split('\n')[0]
                                      }
                                    </span>
                                  )}
                                </div>
                              )}
                            </>
                          )}
                        </div>
                      )}
                          </div>
                        </div>
                      )}
                    </section>
                    {!isScriptMode && (
                      <section
                        aria-label={t('scheduler.editor.layout.notifications')}
                        className="flex shrink-0 flex-col gap-1.5 border-t border-[var(--border-default)] pt-4"
                      >
                        <div className="flex flex-wrap items-start gap-2.5">
                          <span className={cn(FIELD_LABEL, 'flex min-h-[34px] items-center')}>
                            {t('scheduler.editor.layout.notifications')}
                          </span>
                          <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                        <div className="inline-flex h-[34px] items-center gap-1.5">
                          <label
                            className={cn(
                              'inline-flex h-full cursor-pointer items-center gap-2 rounded-full px-1.5',
                              'text-13 leading-none text-[var(--settings-btn-secondary-text)]',
                              'transition-colors hover:bg-[var(--surface-hover)]',
                            )}
                          >
                            <Checkbox
                              checked={form.silentWhenIdle}
                              onChange={() => setField('silentWhenIdle', !form.silentWhenIdle)}
                            />
                            {t('scheduler.editor.fields.silentRun')}
                          </label>
                        </div>
                        {feishuBotReady ? (
                          <label
                            className={cn(
                              'inline-flex h-[34px] cursor-pointer items-center gap-2 rounded-full px-1.5',
                              'text-13 leading-none text-[var(--settings-btn-secondary-text)]',
                              'transition-colors hover:bg-[var(--surface-hover)]',
                            )}
                          >
                            <Checkbox
                              checked={form.notifyFeishu}
                              onChange={() => setField('notifyFeishu', !form.notifyFeishu)}
                            />
                            {t('scheduler.editor.fields.finishSendToFeishu')}
                          </label>
                        ) : (
                          <button
                            type="button"
                            onClick={goConfigFeishuBot}
                            className={cn(
                              'inline-flex h-[34px] items-center whitespace-nowrap rounded-full px-2',
                              'text-13 leading-none text-[var(--settings-btn-secondary-text)]',
                              'transition-colors hover:bg-[var(--surface-hover)]',
                              'focus:outline-none underline-offset-2 hover:underline',
                            )}
                          >
                            {t('scheduler.editor.fields.configFeishu')}
                          </button>
                        )}
                        {wecomGroupReady ? (
                          <label
                            className={cn(
                              'inline-flex h-[34px] cursor-pointer items-center gap-2 rounded-full px-1.5',
                              'text-13 leading-none text-[var(--settings-btn-secondary-text)]',
                              'transition-colors hover:bg-[var(--surface-hover)]',
                            )}
                          >
                            <Checkbox
                              checked={form.notifyWecomGroup === true}
                              onChange={() =>
                                setField('notifyWecomGroup', form.notifyWecomGroup !== true)
                              }
                            />
                            {t('scheduler.editor.fields.finishSendToWecomGroup')}
                          </label>
                        ) : (
                          <button
                            type="button"
                            onClick={goConfigWecomGroup}
                            className={cn(
                              'inline-flex h-[34px] items-center whitespace-nowrap rounded-full px-2',
                              'text-13 leading-none text-[var(--settings-btn-secondary-text)]',
                              'transition-colors hover:bg-[var(--surface-hover)]',
                              'focus:outline-none underline-offset-2 hover:underline',
                            )}
                          >
                            {t('scheduler.editor.fields.configWecomGroup')}
                          </button>
                        )}
                        {!isProjectAutomationMode && (cindyGroups.length > 0 || form.groupDelivery) && (
                          <label
                            className={cn(
                              'inline-flex h-[34px] cursor-pointer items-center gap-2 rounded-full px-1.5',
                              'text-13 leading-none text-[var(--settings-btn-secondary-text)]',
                              'transition-colors hover:bg-[var(--surface-hover)]',
                            )}
                          >
                            <Checkbox
                              checked={Boolean(form.groupDelivery)}
                              onChange={() => {
                                if (form.groupDelivery) {
                                  setField('groupDelivery', null);
                                  return;
                                }
                                const first = cindyGroups[0];
                                if (!first) return;
                                const defaultBot = !first.assistantEnabled ? first.eligibleBuddies[0] : undefined;
                                setField(
                                  'groupDelivery',
                                  defaultBot
                                    ? { groupId: first.id, groupName: first.name, sender: 'bot', botId: defaultBot.botId }
                                    : { groupId: first.id, groupName: first.name, sender: 'assistant' },
                                );
                              }}
                            />
                            {t('scheduler.editor.fields.finishSendToGroup')}
                          </label>
                        )}
                      </div>
                      {!isProjectAutomationMode && form.groupDelivery && (
                        <div className="mt-2 flex flex-wrap items-center gap-2">
                          <Popover open={groupPickerOpen} onOpenChange={setGroupPickerOpen}>
                            <PopoverTrigger asChild>
                              <button
                                type="button"
                                className={cn(
                                  'inline-flex h-[32px] max-w-[240px] items-center gap-1.5 rounded-full border border-[var(--border-default)] px-3',
                                  'text-13 leading-none text-[var(--text-primary)] transition-colors hover:bg-[var(--surface-hover)]',
                                )}
                              >
                                <span className="truncate">
                                  {selectedCindyGroup?.name ?? form.groupDelivery.groupName ?? t('scheduler.editor.fields.groupPickerPlaceholder')}
                                </span>
                                <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]" />
                              </button>
                            </PopoverTrigger>
                            <PopoverContent align="start" sideOffset={6} className="w-[260px] p-1">
                              <div className="max-h-[220px] overflow-y-auto">
                                {cindyGroups.map((group) => (
                                  <button
                                    key={group.id}
                                    type="button"
                                    onClick={() => {
                                      const keepBot =
                                        form.groupDelivery?.sender === 'bot' &&
                                        form.groupDelivery.botId &&
                                        group.eligibleBuddies.some((b) => b.botId === form.groupDelivery?.botId)
                                          ? form.groupDelivery.botId
                                          : undefined;
                                      const fallbackBot = !group.assistantEnabled ? group.eligibleBuddies[0]?.botId : undefined;
                                      const nextBotId = keepBot ?? fallbackBot;
                                      setField(
                                        'groupDelivery',
                                        nextBotId
                                          ? { groupId: group.id, groupName: group.name, sender: 'bot', botId: nextBotId }
                                          : { groupId: group.id, groupName: group.name, sender: 'assistant' },
                                      );
                                      setGroupPickerOpen(false);
                                    }}
                                    className={cn(
                                      'flex w-full items-center justify-between rounded-[8px] px-2.5 py-2 text-left text-13 transition-colors',
                                      'hover:bg-[var(--surface-hover)]',
                                      form.groupDelivery?.groupId === group.id
                                        ? 'font-medium text-[var(--text-primary)]'
                                        : 'text-[var(--text-secondary)]',
                                    )}
                                  >
                                    <span className="truncate">{group.name}</span>
                                  </button>
                                ))}
                              </div>
                            </PopoverContent>
                          </Popover>
                          <Popover open={groupSenderPickerOpen} onOpenChange={setGroupSenderPickerOpen}>
                            <PopoverTrigger asChild>
                              <button
                                type="button"
                                disabled={!selectedCindyGroup}
                                className={cn(
                                  'inline-flex h-[32px] max-w-[200px] items-center gap-1.5 rounded-full border border-[var(--border-default)] px-3',
                                  'text-13 leading-none text-[var(--text-secondary)] transition-colors hover:bg-[var(--surface-hover)]',
                                )}
                              >
                                <span className="truncate">{selectedCindyGroupSenderLabel}</span>
                                <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]" />
                              </button>
                            </PopoverTrigger>
                            <PopoverContent align="start" sideOffset={6} className="w-[220px] p-1">
                              <div className="max-h-[200px] overflow-y-auto">
                                {selectedCindyGroup?.assistantEnabled === true && (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      if (!form.groupDelivery) return;
                                      setField('groupDelivery', {
                                        groupId: form.groupDelivery.groupId,
                                        ...(form.groupDelivery.threadRootId ? { threadRootId: form.groupDelivery.threadRootId } : {}),
                                        ...(form.groupDelivery.groupName ? { groupName: form.groupDelivery.groupName } : {}),
                                        sender: 'assistant',
                                      });
                                      setGroupSenderPickerOpen(false);
                                    }}
                                    className={cn(
                                      'flex w-full items-center rounded-[8px] px-2.5 py-2 text-left text-13 transition-colors hover:bg-[var(--surface-hover)]',
                                      form.groupDelivery.sender === 'assistant'
                                        ? 'font-medium text-[var(--text-primary)]'
                                        : 'text-[var(--text-secondary)]',
                                    )}
                                  >
                                    {t('scheduler.editor.fields.groupSenderAssistant')}
                                  </button>
                                )}
                                {(selectedCindyGroup?.eligibleBuddies ?? []).map((bot) => (
                                  <button
                                    key={bot.botId}
                                    type="button"
                                    onClick={() => {
                                      if (!form.groupDelivery) return;
                                      setField('groupDelivery', {
                                        groupId: form.groupDelivery.groupId,
                                        ...(form.groupDelivery.threadRootId ? { threadRootId: form.groupDelivery.threadRootId } : {}),
                                        ...(form.groupDelivery.groupName ? { groupName: form.groupDelivery.groupName } : {}),
                                        sender: 'bot',
                                        botId: bot.botId,
                                      });
                                      setGroupSenderPickerOpen(false);
                                    }}
                                    className={cn(
                                      'flex w-full items-center rounded-[8px] px-2.5 py-2 text-left text-13 transition-colors hover:bg-[var(--surface-hover)]',
                                      form.groupDelivery?.sender === 'bot' && form.groupDelivery?.botId === bot.botId
                                        ? 'font-medium text-[var(--text-primary)]'
                                        : 'text-[var(--text-secondary)]',
                                    )}
                                  >
                                    <span className="truncate">{bot.name}</span>
                                  </button>
                                ))}
                              </div>
                            </PopoverContent>
                          </Popover>
                        </div>
                      )}
                          </div>
                        </div>
                        <p className="pl-[calc(4.5rem+0.625rem)] text-xs leading-[1.45] text-[var(--text-secondary)]">
                          {t('scheduler.editor.fields.silentRunTooltip')}
                        </p>
                      </section>
                    )}
                  </div>
              </div>
            </div>
          )}
          {(mode !== 'gallery' || isEdit || isProjectAutomationMode) && (
            <footer
              inert={promptExpanded || undefined}
              className="flex shrink-0 justify-end border-t border-[var(--border-default)] px-6 py-3"
            >
              <Button
                variant="primary"
                size="lg"
                loading={submitBusy || checkingShare}
                type="button"
                aria-label={
                  isEdit
                    ? t('scheduler.editor.promptDialog.saveAria')
                    : t('scheduler.editor.promptDialog.createAria')
                }
                onClick={() => void handleSubmit()}
                disabled={submitBusy || checkingShare || isTargetHostOffline || awaitingNewModelCatalog || (maybeTeammateSchedule && !teammateModelReady)}
                className="min-w-[68px] shrink-0"
              >
                {submitLabel}
              </Button>
            </footer>
          )}
          {promptExpanded && (
            <div
              role="group"
              aria-label={t('scheduler.editor.fields.prompt')}
              className="absolute inset-0 z-raised flex flex-col bg-[var(--confirm-bg)]"
            >
              <header className="flex min-h-[72px] shrink-0 items-center gap-4 px-6 pt-4 pb-3.5">
                <p className="min-w-0 flex-1 text-24 font-medium leading-[1.33] text-[var(--msg-assistant-text)]">
                  {t('scheduler.editor.fields.prompt')}
                </p>
                <Button variant="secondary" size="lg" type="button" onClick={() => setPromptExpanded(false)}>
                  <Minimize2 size={12} aria-hidden />
                  {t('scheduler.editor.promptDialog.collapsePrompt')}
                </Button>
              </header>
              <div className="min-h-0 flex-1 px-6 pb-6">
                <div className="flex h-full flex-col overflow-hidden rounded-lg border border-[var(--settings-input-border)] bg-[var(--settings-input-bg)]">
                  <div className="min-h-0 flex-1 p-4">
                    {promptField('overflow-y-auto', true)}
                  </div>
                  <div className="flex shrink-0 items-center justify-between gap-2 px-3 py-2">
                    <div className="min-w-0 flex-1">
                      <FieldVoiceInputNotice
                        {...promptVoice.noticeProps}
                      />
                    </div>
                    <VoiceInputButton
                      {...promptVoice.buttonProps}
                      testId="schedule-prompt-expanded-voice"
                      tipSide="top"
                    />
                  </div>
                </div>
              </div>
            </div>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
