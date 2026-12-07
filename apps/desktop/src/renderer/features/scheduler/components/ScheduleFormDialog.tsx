import { ErrorNotice } from '@/components/ui/error-notice';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
  useDevicesPluginEngines,
  usePluginEngines,
  useRemotePluginEngines,
} from '@/hooks/usePluginEngines';
import { useModelRouteDevices } from '@/hooks/useModelRouteDevices';
import { deviceDisplayName } from '@/lib/deviceName';
import {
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

/** 可直接运行的最小协议示例，帮助用户理解 stdout 的 JSONL 约束。 */
const SCRIPT_PROTOCOL_PYTHON_EXAMPLE = `import json

print(json.dumps({
    "protocol": "cindy-script/1",
    "type": "complete",
    "resultText": "done"
}))`;

/** 持续运行的协议样板:先 ready,之后定时心跳、每个事件回 event_result,收 stop 才退出。 */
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

/** i18n suffix for every credential-safe utility candidate diagnostic. */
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

/**
 * 前置检查相关 IPC 失败的 toast:先走 extractIpcError 剥掉 `[CODE]` 编码前缀
 * (规则 13:renderer 消费 IPC 错误统一解码,不给用户看协议内码),非 IPC 错误原样展示。
 */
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
  /** 本次新建/编辑的目标执行设备；null/undefined = 本机。 */
  targetDeviceId?: string | null;
  /** 目标远程设备名称（用于展示与项目选择器）。 */
  targetDeviceName?: string | null;
  /** 可选远程可控设备列表（仅新建且非锁定时允许在表单顶部切换）。 */
  selectableDevices?: readonly SelectableDevice[];
  /** true = 锁定目标设备不可切换（如从某项目分组 + 入口或插件新建进入）。 */
  lockTargetDevice?: boolean;
  /** 新建弹窗内用户切换目标设备时的同步回调。 */
  onTargetDeviceChange?: (deviceId: string | null) => void;
  /** 从外部推荐卡片进入新建弹窗时，直接把对应模板应用到表单。 */
  initialTemplate?: ScheduleTemplate | null;
  /** 外部快捷入口的新建表单覆写；只负责预填，仍须用户主动提交。 */
  initialValues?: Partial<ScheduleFormState> | null;
  onSubmit: (
    input: CreateScheduleInput | UpdateScheduleInput,
    isEdit: boolean,
    targetDeviceId?: string | null,
  ) => Promise<void>;
  /** 项目分组里"+"按钮的便捷入口：仅预填 workingDir，等同于普通新建（用户级 schedule，
   *  不写 schedules.json，可继续选模板、改项目）。 */
  initialWorkingDir?: string | null;
  /** 编辑 project schedule 时为 true，保存走 schedules.json upsert。 */
  editProjectSchedule?: boolean;
  /**
   * 本次新建面板是由哪个插件请求打开的（agent 槽 schedule 加档）。非空时在标题下
   * 显示来源标注，让用户看清是谁请求建这条任务 —— 预填内容来自插件，用户必须知道
   * 自己在替谁保存。仅展示，不影响提交内容。
   */
  requestedByGhostName?: string | null;
}

/** Inline field labels share one column so every control in the form lines up. */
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
  // 能否接收 Webhook 由任务所在电脑决定：没有 Cindy 账号时不显示开关。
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
  // 插件事件只在本机交接，不需要账号；未登录时「事件」优先提供插件事件，否则提供指定 PR。
  const pluginEventCandidates = usePluginEventSources(!isRemoteHost);
  const pluginEventsAvailable = !isRemoteHost && (pluginEventCandidates?.length ?? 0) > 0;
  // The official GitLab plugin can be GitLab's connection: it polls with its own account, no Webhook address needed.
  const gitlabPluginCandidate = !isRemoteHost
    ? (pluginEventCandidates?.find((candidate) => isGitlabPluginId(candidate.plugin)) ?? null)
    : null;
  const { form, setField, selectModelConfiguration, selectPluginEngine, selectModelGroup, setDestination, setRunMode, selectBoundSession, applyTemplateAgentFields, reset, toInput, validate } = formApi;
  // "运行会话"三态(fresh / persistent / bound)与心跳形态派生值。
  // hasRealBinding = targetSessionId 为真实会话 id(B 已绑 / C 已选 / MCP 手绑),
  // 此时目录 / worktree / fastMode 由绑定会话决定,表单隐藏对应字段。
  const runMode = deriveRunMode(form);
  const isBound = hasRealBinding(form);
  const boundSessionIds = useMemo(
    () => (isBound ? [form.targetSessionId] : []),
    [isBound, form.targetSessionId],
  );
  const boundSessionReferences = useSessionReferences(boundSessionIds, activeTargetDeviceId);
  const boundSessionReference = isBound
    ? boundSessionReferences.get(form.targetSessionId)
    : undefined;
  // An explicit automation selection wins; legacy locations only seed fresh runs.
  const boundAgentDeviceId = boundSessionReference?.agentDeviceId ?? null;
  const selectedAgentDeviceId = form.modelAgentDeviceId !== undefined
    ? form.modelAgentDeviceId || null
    : isBound ? boundAgentDeviceId : form.agentDeviceId || null;
  // 远程宿主任务默认从该远程宿主自身目录拉取可用 Agent 与模型供应商。
  const catalogDeviceId = isRemoteHost ? activeTargetDeviceId : selectedAgentDeviceId;
  const { availableVendors, loaded: agentsLoaded, loading: agentsLoading } = useAvailableAgents(catalogDeviceId);
  const modelVisibilityVersion = useModelVisibilityVersion();
  const caps = useAgentCapabilities(form.agentKind, catalogDeviceId ?? undefined);
  const localProviders = useProviders();
  const deviceProviders = useDeviceProviders(catalogDeviceId ?? undefined);
  const { providers, loading: providersLoading } = catalogDeviceId ? deviceProviders : localProviders;
  // Old peers explicitly lacking provider:list still expose their model capabilities.
  // An ordinary lookup error or an empty modern catalog must not take this fallback.
  const legacyRemoteCatalog = !!catalogDeviceId && deviceProviders.unsupported;
  // Do not calibrate saved choices against a provisional local or loading snapshot.
  const modelCatalogReady = (!isBound || form.modelAgentDeviceId !== undefined || !!boundSessionReference) && !caps.loading && !providersLoading;
  const hideWorkspaceFields = runMode === 'bound' || isBound;
  // 长提示词在弹窗里只显示三行,展开后在面板内铺满编辑;收起后回到原来的卡片布局。
  const [promptExpanded, setPromptExpanded] = useState(false);
  const promptExpandButtonRef = useRef<HTMLButtonElement>(null);
  const promptWasExpanded = useRef(false);
  useEffect(() => {
    // 展开时被遮住的内容是 inert 的,撤掉之后才聚得进去:收起后把焦点还给入口按钮。
    if (promptWasExpanded.current && !promptExpanded) promptExpandButtonRef.current?.focus();
    promptWasExpanded.current = promptExpanded;
  }, [promptExpanded]);
  const formScrollRef = useRef<HTMLDivElement>(null);
  const formContentRef = useRef<HTMLDivElement>(null);

  const preserveTriggerScrollPosition = () => {
    const viewport = formScrollRef.current;
    const content = formContentRef.current;
    // Removing the Webhook fields must not clamp scrollTop and pull the control
    // away from the pointer. Reserve only the currently visible scroll extent.
    if (viewport && content && viewport.scrollTop > 0) {
      content.style.minHeight = `${viewport.scrollTop + viewport.clientHeight}px`;
    }
  };

  const releaseUnusedScrollSpace = () => {
    const viewport = formScrollRef.current;
    const content = formContentRef.current;
    if (!viewport || !content?.style.minHeight) return;
    // Returning upwards releases the space without moving the visible content.
    content.style.minHeight = viewport.scrollTop > 0
      ? `${Math.min(parseFloat(content.style.minHeight), viewport.scrollTop + viewport.clientHeight)}px`
      : '';
  };
  useEffect(() => {
    // 关闭时也清掉展开态:否则下次打开会直接停在展开层,焦点也会落到入口按钮上。
    // promptWasExpanded 一起清:此路径不经用户收起,焦点不应再被还给入口按钮。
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
      // Save may be below the notice in a scrolled form. The shared alert toast
      // stays visible above the dialog and announces the localized failure.
      toast.error(t(`chat.remoteError.${code}`));
    } else toast.error(message);
  };
  const [mode, setMode] = useState<'gallery' | 'form'>('form');
  // 前置检查「测试运行」状态:结果只在弹窗内展示,不落任何记录。
  const [hookTesting, setHookTesting] = useState(false);
  const [hookTestResult, setHookTestResult] = useState<Awaited<
    ReturnType<typeof window.electronAPI.maker.schedule.testPreRunHook>
  > | null>(null);
  // 前置检查「AI 生成」内联面板:用户描述需求 → 生成脚本落盘 → 命令自动回填。
  const [hookGenOpen, setHookGenOpen] = useState(false);
  const [hookGenDesc, setHookGenDesc] = useState('');
  const [hookGenerating, setHookGenerating] = useState(false);
  const [hookGenPath, setHookGenPath] = useState<string | null>(null);
  const [hookGenFailure, setHookGenFailure] = useState<UtilityTextFailure | null>(null);
  // 命令输入框的拖拽悬停态(高亮提示可放置)。
  const [hookDragOver, setHookDragOver] = useState(false);

  /** 选中/拖入脚本文件 → 按扩展名+平台生成调用命令并回填(纯代码映射,见 scheduleFormLogic)。 */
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

  /** 「浏览」按钮:系统文件选择器选脚本。 */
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
  // 仅编辑已存在的 project schedule 时才进入"项目自动化"模式（写 schedules.json + 锁项目 + 隐藏模板）；
  // 普通新建（包括项目分组"+"带 workingDir 预填）一律走用户级路径，UI 与顶部"新建自动化"对齐。
  const isProjectAutomationMode = editProjectSchedule;
  const projectWorkingDir = editProjectSchedule ? (initial?.workingDir ?? null) : null;
  const isTemplateMode = mode === 'gallery' || !!selectedTemplate;
  // script/agent 双执行模式的唯一判别常量——所有条件渲染共用,避免散拷漂移
  const isScriptMode = (form.executionMode ?? 'agent') === 'script';
  // 持续运行第一期只支持脚本；表单里 agent 下禁选，保存时校验再拦一道。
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
  // 插件引擎(docs/plans/acp-plugin-bridge.md)支持本机与同账号其他电脑及分享开放的插件引擎，
  // 可用于新建任务、持续会话、绑定非 SSH 任务、伙伴例行任务与项目自动化；仅脚本执行不可用。
  // 当表单目标宿主为远程电脑（isRemoteHost）时，改为读取该远程宿主的插件引擎目录，避免拿本机目录
  // 误判远程电脑本地安装的插件引擎为“不可用”。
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
  const pluginRouteDevices = useModelRouteDevices({
    controlledDeviceId: null,
    leadAgentDeviceId: pluginEngineChoice?.deviceId ?? selectedAgentDeviceId,
  });
  // 收到的插件引擎分享不在 pluginRouteDevices 里(那里只有内置供应商的分享)，与新建任务一样单独并入；
  // 内置供应商的分享提供不了插件引擎，不作为来源读取。
  const rememberedPluginEngineDeviceId = pluginEngineChoice?.deviceId ?? null;
  const {
    pluginEngineDevices: sharedPluginEngineDevices,
    nameFor: providerShareDeviceName,
  } = useProviderShareAgentDevices(pluginEnginesAllowed && !isRemoteHost ? [rememberedPluginEngineDeviceId] : []);
  const remotePluginSources = useMemo<readonly PluginEngineSource[]>(() => {
    if (!open || !pluginEnginesAllowed || form.primaryHostKey || isRemoteHost) return [];
    const sources: PluginEngineSource[] = (pluginRouteDevices.devices ?? [])
      .filter(({ deviceId }) => !isProviderShareAgentDeviceId(deviceId))
      .map(({ deviceId, name }) => ({ deviceId, name }));
    for (const { deviceId, name } of sharedPluginEngineDevices) sources.push({ deviceId, name: name || null });
    // 已选的分享已暂停或已不在时仍保留一行，让用户看得到、换得走。
    if (isProviderShareAgentDeviceId(rememberedPluginEngineDeviceId)
      && !sources.some(({ deviceId }) => deviceId === rememberedPluginEngineDeviceId)) {
      sources.push({ deviceId: rememberedPluginEngineDeviceId!, name: providerShareDeviceName(rememberedPluginEngineDeviceId) });
    }
    return sources;
  }, [
    open,
    pluginEnginesAllowed,
    form.primaryHostKey,
    isRemoteHost,
    pluginRouteDevices.devices,
    sharedPluginEngineDevices,
    rememberedPluginEngineDeviceId,
    providerShareDeviceName,
  ]);
  const remotePluginDeviceIds = useMemo(
    () => remotePluginSources.map((device) => device.deviceId),
    [remotePluginSources],
  );
  const { catalogues: remotePluginCatalogues, read: readRemotePluginCatalogues } = useDevicesPluginEngines(remotePluginDeviceIds);
  const activeRemotePluginDeviceId = pluginEngineChoice?.deviceId ?? null;
  const activeRemotePluginDeviceListed = !!activeRemotePluginDeviceId
    && remotePluginDeviceIds.includes(activeRemotePluginDeviceId);
  useEffect(() => {
    if (open && activeRemotePluginDeviceListed && activeRemotePluginDeviceId) {
      readRemotePluginCatalogues(activeRemotePluginDeviceId);
    }
  }, [open, activeRemotePluginDeviceListed, activeRemotePluginDeviceId, readRemotePluginCatalogues]);
  const remoteDisable = useRemoteProviderDisable();
  const pluginEngineChoices = useMemo<readonly PluginEngineChoice[]>(() => {
    if (isRemoteHost) return hostPluginEngineList;
    const remote = remotePluginEngineChoices(
      remotePluginSources,
      remotePluginCatalogues,
      deviceDisplayName,
      hostPluginEngineList,
      remoteDisable,
    );
    return remote.length ? [...hostPluginEngineList, ...remote] : hostPluginEngineList;
  }, [isRemoteHost, hostPluginEngineList, remotePluginSources, remotePluginCatalogues, remoteDisable]);
  const hasLocalPluginEnginesRef = useRef(false);
  hasLocalPluginEnginesRef.current = pluginEngineList.length > 0;
  const readPluginEngineCatalogues = useCallback(() => {
    if (isRemoteHost) {
      remoteHostPluginCatalogue.refresh();
      return;
    }
    if (hasLocalPluginEnginesRef.current) requestPluginEnginesRefresh();
    readRemotePluginCatalogues();
  }, [isRemoteHost, remoteHostPluginCatalogue, readRemotePluginCatalogues]);
  // 远程宿主或远程电脑目录尚未读回(null/未 settle)时不误报不可用，保存时由目标主进程实时准入裁决。
  const hostPluginCatalogueUnknown = isRemoteHost
    && !activeRemotePluginDeviceId
    && (remoteHostPluginCatalogue.engines === null || !remoteHostPluginCatalogue.settled);
  const remotePluginCatalogueUnknown = !!activeRemotePluginDeviceId
    && (remotePluginCatalogues.get(activeRemotePluginDeviceId) ?? null) === null;
  const pluginEngineUnavailable = !!pluginEngineChoice
    && !hostPluginCatalogueUnknown
    && !remotePluginCatalogueUnknown
    && !resolveActivePluginEngine(pluginEngineChoices, pluginEngineChoice);
  const schedulePluginEngines = useMemo(
    () => pluginEnginesAllowed && (pluginEngineChoices.length > 0 || remotePluginDeviceIds.length > 0 || !!pluginEngineChoice)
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
      remotePluginDeviceIds.length,
      pluginEngineChoice,
      readPluginEngineCatalogues,
      selectPluginEngine,
    ],
  );
  // 模型组(model-groups.md §6.3)：新建任务时按模式选来源。脚本不跑 Agent，不提供；记住的模式后来被删掉时按没选处理。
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
          // 合并整个供应商的路由像一个供应商列出来：选其中的模型后补记这条路由，每次运行由它决定用哪个成员。
          // 表单是函数式更新，与紧挨着的选模型在同一次点击里合并。
          onAttach: (selection: ModelGroupSelection) => selectModelGroup(selection.id),
          onManage: () => navigateToModelGroups('/settings?tab=model-groups'),
        }
      : undefined,
    [modelGroupsAllowed, modelGroupsConfig, scheduleModelGroupId, selectModelGroup, navigateToModelGroups],
  );
  // 项目自动化的配置文件不保存插件前置检查(插件装在各自的电脑上),只提供脚本。
  const usePluginSource = form.preRunSource === 'plugin' && !isProjectAutomationMode;
  const setPreRunPluginId = useCallback((pluginId: string) => setField('preRunPluginId', pluginId), [setField]);
  const submitLabel = isEdit
    ? t('scheduler.editor.promptDialog.save')
    : t('scheduler.editor.promptDialog.create');
  // UI 三选一；manual 仅表示不启用定时，已有组合配置在未切换触发方式时原样保留。
  // A single PR is one of the event sources (2026-11-24); its storage stays the separate prTrigger field.
  const triggerMode = form.prEnabled || form.webhookEnabled ? 'webhook' : form.manual ? 'manually' : 'automatic';
  const eventMode = triggerMode === 'webhook';
  // 指定对象：GitHub PR / Issue 与 GitLab MR / Issue。PR、MR 存为 prTrigger（按链接区分平台）；GitHub Issue
  // 存为带编号的 GitHub App 来源，GitLab Issue 存为带项目与编号的 GitLab 地址；*-item 表示尚未识别。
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
  // Address-based senders still need an account; a saved one stays hidden (and preserved) while signed out.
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
  // Read the durable opt-in, never infer it from an empty model or a matching snapshot.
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

  /** 前置检查「AI 生成」:描述 → utility model 生成脚本落盘 → 命令回填输入框。 */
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
    // 脚本在本机生成。Agent 在另一台电脑时它的模型与来源只在那台可用,改用本机的
    // 辅助模型兜底链,不把那台的来源 id 当成本机来源。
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
        // Remote selections use the existing local utility-model fallback above.
        modelAgentDeviceId: remoteAgentLocation ? undefined : form.modelAgentDeviceId,
        // bound 任务的缺省模型/来源维度由 main 按绑定会话补齐；provider/model 的显式
        // 覆盖仍原样透传。persistent 任务即使已回写 targetSessionId，也按任务级选择生成。
        agentKind: remoteAgentLocation || (resolveBoundSessionRoute && form.modelAgentDeviceId !== '')
          ? undefined : form.agentKind,
        model: inheritsBoundSessionModel || remoteAgentLocation ? undefined : form.model.trim() || undefined,
        // 绑定会话任务:workingDir 不发(表单残留值可能是改绑前的过期项目目录,
        // 显式值会压过会话解析),真实 cwd 由 main 按会话 meta.workDir 解析 ——
        // 落盘目录/自测环境与生产运行一致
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
      // 落盘即自测(installHookScript):直接回显自测结果,无需用户再点「测试」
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

  /** 前置检查「测试运行」:立即执行一次脚本并就地回显 exit code / 输出 / 耗时。 */
  const runHookTest = useCallback(async () => {
    const command = form.preRunHookCommand.trim();
    if (!command || hookTesting) return;
    setHookTesting(true);
    setHookTestResult(null);
    try {
      const result = await window.electronAPI.maker.schedule.testPreRunHook({
        command,
        // 定时触发路径未配置 timeoutMs = 不限时;但交互式测试必须有界,否则
        // 脚本卡死会让 hookTesting 永远不复位、按钮卡死 —— 未配置兜 30s,
        // 显式值也钳到 5min 诊断上限(MCP 可设小时级超时,不能让按钮锁那么久)。
        timeoutMs: Math.min(parsePreRunHookTimeoutMs(form.preRunHookTimeoutSec) ?? 30_000, 300_000),
        // 同 AI 生成:绑定态不发 workingDir(残留值可能过期),交给 main 按会话目录解析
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
    // useWorktree 只在 project workspace 且无会话绑定时会被 buildScheduleInput 保留；
    // 模板要求 worktree 时把表单切到 project 模式并清掉绑定会话（绑定与 worktree
    // 互斥，语义同 setDestination('worktree')），否则保存会被静默打回 false，与
    // 卡片上的「隔离工作区」承诺不符（workingDir 为空时 validate 会要求选目录）。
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

  // Must run after the open/reset effect above so template fields override fresh defaults.
  const appliedInitialTemplate = useRef<string | null>(null);
  const initialTemplatePending = !!initialTemplate && appliedInitialTemplate.current !== initialTemplate.id;
  useEffect(() => {
    if (!open || !initialTemplate || isEdit || isProjectAutomationMode) {
      appliedInitialTemplate.current = null;
      return;
    }
    // Catalog refreshes may change the callback, but must not replace a user's draft.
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
      // Required params are surfaced on submit; while editing, keep the template prompt visible.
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
    // 飞书机器人在「IM 机器人」页的「个人」分栏,缺省 imGroup 会落到默认的 Cindy 栏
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

  // 新建模式下切换目标设备：保留与机器无关的草稿（标题、Prompt、周期、通知），
  // 重置强绑原机上下文的字段（目录、绑定会话、模型路线、插件钩子），避免串机误提交。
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

  // Only implicit local defaults may fall back. Subscribe to every eligible
  // Agent's capabilities so a rejected preferred route can advance without
  // switching the form back and forth just to discover the next Agent's models.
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
    // A model-less, source-less template supplies a preferred Agent, not a route.
    // Keep an explicit source/Agent constraint, but let generic templates work
    // when their preferred Agent has no models visible in the picker.
    const requiredProvider = selectedTemplate?.providerId ?? initialValues?.providerId;
    void modelVisibilityVersion;
    for (const agent of defaultAgents) {
      // A failed roster lookup is unknown, not proof that every runtime is absent.
      // Keep catalog validation and let the host enforce runtime availability.
      const capability = agent === form.agentKind ? caps.capabilities
        : agent === 'claude-code' ? claudeDefaultCaps.capabilities
          : agent === 'codex' ? codexDefaultCaps.capabilities : piDefaultCaps.capabilities;
      // Filter before resolving history AND recommendation fallback; rejecting
      // only the first result would strand a usable second model in the catalog.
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
    // No usable combination: leave the picker empty rather than retaining a
    // misleading historic value. Submission asks the user to select one.
    if (form.model) setField('model', '');
    if (form.providerId !== (requiredProvider ?? '')) setField('providerId', requiredProvider ?? '');
    if (form.effort) setField('effort', '');
  }, [resolvesImplicitDefault, defaultCapabilitiesLoading, defaultAgents, selectedTemplate, initialValues,
    providersLoading, agentsLoaded, agentsLoading, providers, modelVisibilityVersion,
    caps.capabilities, claudeDefaultCaps.capabilities, codexDefaultCaps.capabilities, piDefaultCaps.capabilities,
    form.agentKind, form.model, form.providerId, form.effort, setField]);

  // 选着插件引擎时内置模型字段只是切回内置时的初值，不参与可用性判断(插件引擎另判，见下)。
  // 选着还在的模式时同理：新建任务由模式选来源，存下的具体模型只在模式被删后才用。
  const modelUnavailable = !isScriptMode && !pluginEngineChoice && !scheduleModelGroups?.active && modelCatalogReady && (
    (!!form.model.trim() && (
      (agentsLoaded && !availableVendors.has(form.agentKind === 'claude-code' ? 'cc' : form.agentKind))
      || (!legacyRemoteCatalog && !effectiveSourceIdForModel(providers, form.providerId || null, form.model, form.agentKind))
      || isExplicitScheduleModelUnavailable(form.model, caps.capabilities?.availableModels)
    )) || (!isEdit && !isBound && !agentsLoading && !form.model.trim())
  );

  // Keep a bound model paired with its execution computer when switching run modes.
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

  // Fast 模式门控：agent 级 hasFastMode × 该 (生效来源, 模型) 的 supportsFastMode（per-provider，
  // 唯一真相）。生效来源按 form.providerId 解析（空则该模型的默认来源）。Claude 当前 hasFastMode
  // 虽为 true，但只有模型本身支持 fast 才显示。
  const showFastModeToggle = Boolean(
    caps.capabilities?.hasFastMode &&
      currentModel &&
      sessionModelSupportsFastMode(providers, form.providerId ?? null, currentModel.id, form.agentKind),
  );

  // 切到 Claude / 不支持 fast 的模型时，清掉表单里残留的 fast 态，
  // 杜绝脏值经 toInput 流向 createSession（与上面 effort 失配自动清除同思路）。
  useEffect(() => {
    if (!isEdit && !editProjectSchedule && modelCatalogReady && !form.modelAgentKind && providers.length > 0 && form.fastMode && !showFastModeToggle) {
      setField('fastMode', false);
    }
  }, [isEdit, editProjectSchedule, modelCatalogReady, form.modelAgentKind, providers.length, form.fastMode, showFastModeToggle, setField]);

  const awaitingNewModelCatalog = !isEdit && !editProjectSchedule && !isScriptMode && !isBound
    && (!modelCatalogReady || defaultCapabilitiesLoading || (!agentsLoaded && agentsLoading));

  const submitBusy = submitting || stoppingPromptVoice;

  const handleSubmit = async () => {
    if (submitBusy || submittingRef.current || awaitingNewModelCatalog || (maybeTeammateSchedule && !teammateModelReady)) return;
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
    // 选的插件引擎已停用、卸载或报告不可用：不保存，也不悄悄换成内置模型。
    if (pluginEngineUnavailable) {
      submittingRef.current = false;
      toast.warning(t('scheduler.editor.validation.pluginEngineUnavailable'));
      return;
    }
    if (isTargetHostOffline) {
      submittingRef.current = false;
      toast.info(t('scheduler.devicePicker.offlineActionHint'));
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
        // 项目自动化保存反馈由 ProjectAutomationNotifyBridge 监听 reconciled 事件统一弹出
        // （文案含项目名 + 增删改数量），此处不要再弹通用 toast，否则保存一次会出现两条提示。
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
      // Editing the prompt isn't consent to send the new output to an existing destination.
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

  // 紧凑卡片与展开层共用同一个输入框定义:值、占位符、字号与主题都只有一处。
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
          {/* 展开编辑时这些内容被盖在下面:inert 让 Tab 与读屏都停在展开层里。 */}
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
                      {/* Project configuration currently supports Agent execution only. */}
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
                              // 持续运行只对脚本开放：切回 AI 任务时这个轴跟着退回单次，
                              // 不让一个对当前执行方式无效的选择留在表单里。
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
                                // 常驻脚本要目录当 cwd：切过来时把对话工作区抬成项目，
                                // 用户再选目录即可，不会存下一条没有 cwd 的配置。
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
                              {/* 展开时只保留展开层里那一个输入框:两个同名 textarea 会让 Tab
                                  闯进被遮住的那个,读屏也会重复播报。 */}
                              {!promptExpanded && promptField('overflow-y-auto')}
                            </div>
                            <div className="flex min-h-[44px] shrink-0 items-center gap-0 border-t border-[var(--settings-input-border)] px-2.5 py-2">
                              <div className="flex min-w-0 flex-1 items-center gap-0">
                                {/* heartbeat 形态(hideWorkspaceFields)下目录 / worktree / fastMode
                        由绑定会话决定,runner 忽略 schedule 上的值 —— 直接隐藏,不渲染
                        一排改了也无效的控件。B 态未绑定时仍显示(首次 fire 要用)。 */}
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
                                  hostOnly={isRemoteHost || !!form.primaryHostKey}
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
                                      modelAgentDeviceId: isRemoteHost ? '' : (agentDevice?.deviceId ?? ''),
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
                                  agentDeviceId={isRemoteHost ? undefined : (selectedAgentDeviceId ?? undefined)}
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
                                    // Fast-only edits also make legacy model selections explicit.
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
                            {/* "运行会话"三态:合并了旧 persistentSession 开关与手绑会话两个概念。
                  fresh = 每次新建;persistent = 持续会话(首次 fire 创建后续绑,归档后恢复原任务);
                  bound = 绑定已有会话(picker 选,归档后恢复，删除/丢失时自动 pause)。
                  project 自动化模式只显 fresh/persistent —— schedules.json 没有
                  targetSessionId 通道,bound 在该模式无法落库。 */}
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
                          {/* bound 态:单行会话选择器(换选即换绑,选择器旁带"打开会话")。
                不再叠加绑定卡片 —— 标题在 select 里已可见,单独的"解除绑定"
                也多余(换选 / 切三态即可,且切换非破坏性)。 */}
                          {runMode === 'bound' && (
                            <ThreadPickerInline
                              value={form.targetSessionId}
                              onSelect={selectBoundSession}
                              onOpen={(id) => void openReferencedSession(id)}
                              reference={boundSessionReference}
                              deviceId={activeTargetDeviceId}
                            />
                          )}
                          {/* persistent 已绑(runner 回写):无选择器,用卡片展示绑定信息。
                project 模式不传 onUnbind —— schedules.json 无 targetSessionId
                通道,解绑保存无法落库,按钮只会制造静默失败。 */}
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
                              // Without an account or event plugins, a specific GitHub PR is the source this computer can use.
                              enterGithubItemPending();
                            } else {
                              if (form.prEnabled) setField('prEnabled', false);
                              setField('webhookEnabled', mode === 'webhook');
                              // Without an account, address-based senders cannot receive here.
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
                            // A single PR needs no account, so the event trigger is always available.
                            ...(!isProjectAutomationMode || eventMode ? [{ value: 'webhook', label: t('scheduler.editor.trigger.event') }] : []),
                          ]}
                        />
                        {/* 自动模式:cron chip + 一次(recurring 反向)。手动模式:两者全部隐藏——cron 占位值仍在 form 里,提交合法。 */}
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
                      {/* 项目配置不保存接收地址；未登录时保留已配置的触发方式。 */}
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
                              // A GitLab issue keeps its project and number while switching how it is received.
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
                              // A specific item is resolved by its item fields; every other sender is a webhookTrigger.
                              if (value === 'github-item') {
                                if (!githubItemScope) enterGithubItemPending();
                                return;
                              }
                              if (value === 'gitlab-item') {
                                if (!gitlabItemScope) enterGitlabItemPending();
                                return;
                              }
                              leaveItemScope();
                              // 切到自定义时，用当前预设的格式作为起点，避免从空白开始写。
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
                                    // MRs prefer the GitLab plugin when installed; saved prTriggers and explicit poll selection stay on state reads.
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
                                      // GitLab has no push: state changes are found by the timed check, so turn it on.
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
                                  // Issues prefer the GitLab plugin (no Webhook setup) when it is installed.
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
                      {/* 2026-11-24：所有事件来源都可以同时定时检查，用来兜底离线或漏掉的事件。 */}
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
                      {!isScriptMode && (
                        <div className="flex flex-wrap items-start gap-2.5">
                          <span className={cn(FIELD_LABEL, 'flex min-h-[34px] items-center')}>
                            {t('scheduler.editor.preRunHook.label')}
                          </span>
                          <div className="min-w-0 flex-1">
                      {/* 前置检查(Pre-run Hook):触发时先执行脚本,exit 0 放行 / exit 2 跳过本轮
                (不启动 agent、零 token);报错 / 超时会阻止本轮并记录失败。
                仅 agent 模式展示——script 模式任务本体就是脚本,再叠一层脚本闸门是套娃。 */}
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
                                    // 手动改写命令后"脚本已生成:<path>"标签不再对应当前命令,一并清掉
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
                              {/* AI 生成内联面板:描述想要的检查条件 → 生成脚本落盘 → 命令回填 */}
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
                loading={submitBusy}
                type="button"
                aria-label={
                  isEdit
                    ? t('scheduler.editor.promptDialog.saveAria')
                    : t('scheduler.editor.promptDialog.createAria')
                }
                onClick={() => void handleSubmit()}
                disabled={submitBusy || isTargetHostOffline || awaitingNewModelCatalog || (maybeTeammateSchedule && !teammateModelReady)}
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
                {/* 这一层的边框就是输入框自己的框:多行输入一律 8px(DESIGN §5),
                    不随铺满面板升成 12px 容器档。紧凑卡片的 12px 属于装着输入框与工具条的外框。 */}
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
