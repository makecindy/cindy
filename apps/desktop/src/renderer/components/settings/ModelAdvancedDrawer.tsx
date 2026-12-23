import { displayPricingComponent, isDisplayPricingTableRedundant } from '@/lib/displayPricingFormat';
import { DisplayPricingDetails, DisplayPricingQuote } from '@/components/DisplayPricingDetails';
import { Button } from '@/components/ui/button';
import { Select } from '@/components/ui/select';
import { localizedModelDescription } from '@/lib/modelDescriptions';
import { providerDisplayName } from '@/lib/providerDisplayName';
import { localizedModelName, localizedBrandName } from '@/lib/modelDisplayNames';
/**
 * ModelAdvancedDrawer —— 单模型配置面板。宽屏配置与事实并列，窄屏按同一顺序排成一列。
 *
 * 为什么行尾只有这一个入口:它替代了原先的「⋯」菜单。那个菜单里三项(自定义报价 /
 * 停用此模型 / 删除本机模型)全部搬进本抽屉 —— 一项能力都没减,但用户不必先猜「配置藏在
 * 哪个菜单里」。
 *
 * 分段职责:
 *   - 引擎 / 推理 / 上下文控制与只读事实同时可见;窗口规格紧随上下文输入。
 *   - 默认推理强度 / 上下文上限 / 引擎支持 = **可配置项**,各自写入不同的既有存储
 *     (providerModelMemory / model-context-limit-store / modelVisibilityPrefs)。
 *   - 底部动作区 = 准入轴(停用)与本机文件(删除),与上面的显示轴严格分开。
 *
 * 「显示」与「停用」是两根正交的轴,语义见 UnifiedModelList 头注:开关管陈列,
 * 停用管准入。抽屉把它们放在视觉上分离的位置(引擎支持 vs 底部动作区),不混成一个控件。
 */

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { AlertTriangle, Check, ChevronDown, CircleHelp, Minus, Trash2, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { SegmentedControl } from '@/components/ui/segmented-control';
import { cn } from '@/lib/utils';
import { providerViewToCustomProviderConfig, updateCustomProvider } from '@/lib/customProviders';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem } from '@/components/ui/dropdown-menu';
import { MODEL_HARNESS_COLOR } from '@/lib/modelHarnessPresentation';
import { ModelCompatibilityNotice } from '@/components/new-chat/ModelCompatibilityNotice';
import { MODEL_PROTOCOL_LABEL, MODEL_PROTOCOL_OPTIONS } from '@/lib/modelProtocolLabel';
import { toast } from '@/lib/toast';
import { Tip } from '@/components/ui/tooltip';
import { Switch } from '@/components/ui/switch';
import { ClaudeMark } from '@/components/icons/ClaudeMark';
import { CodexMark } from '@/components/icons/CodexMark';
import { PiMark } from '@/components/icons/PiMark';
import { useModelContextLimit } from '@/hooks/useModelContextLimit';
import { useModelImageInputOverride } from '@/hooks/useModelImageInputOverride';
import { parseContextTokenInput } from '../../../shared/modelContextLimit';
import { ModelCompactionSettings } from './ModelCompactionSettings';
import { modelPriceDetailRows, type ModelPricePresentation } from '@/lib/modelPriceFormat';
import {
  isModelEnabled,
  setModelVisibility,
  isModelVisibilityCustomized,
  resetModelVisibilities,
  useModelVisibilityVersion,
} from '@/state/modelVisibilityPrefs';
import {
  clearProviderModelEffort,
  getProviderModelEffort,
  setProviderModelEffort,
  useProviderModelMemoryVersion,
} from '@/state/providerModelMemory';
import { EFFORT_TIER_COLORS } from '@/themes/effortTierColors';

import {
  classifyVisionCapability,
  providerWireProtocolForApi,
  providerBaseUrlForApi,
  clampEffortToSupported,
  EFFORT_VALUES,
  isAgentSelectableModel,
  isOrganizationManagedProvider,
  runtimeCustomProviderId,
  modelProtocolComparison,
  pickRecommendedAgent,
} from '@cindy/model-providers';
import type {
  AgentKind,
  CatalogModel,
  Effort,
  PiModelApi,
  ProviderView,
} from '@cindy/model-providers';

import { isLocalRuntimeBetaProviderId, isManagedSidecarProviderId, MANAGED_OLLAMA_PROVIDER_ID } from '../../../shared/localModelRuntime';
import { MANAGED_LLAMACPP_PROVIDER_ID, supportsLlamaCppMillionContext, llamaCppMaxContextSize } from '../../../shared/llamaCpp';
import { modelBrand } from './modelManagementPresentation';
import { ModelPriceOverrideDialog } from './ModelPriceOverrideDialog';
import type { UnionModelRow } from './UnifiedModelList';

const AGENT_LABEL: Record<AgentKind, string> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  pi: 'Pi',
};

const AGENT_MARK: Record<AgentKind, (size: number) => ReactNode> = {
  'claude-code': (size) => <ClaudeMark size={size} />,
  codex: (size) => <CodexMark size={size} />,
  pi: (size) => <PiMark size={size} />,
};

/** 抽屉里的档位顺序 = 目录枚举顺序（弱到强）。ultra 只在模型真的提供时出现。 */
const EFFORT_ORDER = EFFORT_VALUES;

/**
 * K / M 缩写在真实数据里是**歧义的**:contextWindow 同时存在 1,000,000、1,050,000、
 * 1,048,576 三种写法,都会被印成「1M」。所以详情处一律给带千分位的准确 token 数,
 * 括注里才给约数 —— 列表那种空间紧的位置继续用缩写。
 */
function formatExactTokens(tokens: number, locale: string): string {
  return tokens.toLocaleString(locale);
}

function approxTokens(tokens: number): string {
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return `${Number.isInteger(m) ? m : Number(m.toFixed(2))}M`;
  }
  if (tokens >= 1000) return `${Math.round(tokens / 1000)}K`;
  return String(tokens);
}

/** 定义列表的一行:左标签右值 + 细分隔线。 */
function Row({
  label,
  children,
  muted,
}: {
  label: string;
  children: React.ReactNode;
  muted?: boolean;
}) {
  return (
    <div className="flex min-h-[34px] items-center justify-between gap-4 border-b border-[var(--settings-theme-card-border)] py-2 last:border-b-0">
      <span className="shrink-0 text-13 text-[var(--text-secondary)]">{label}</span>
      <span
        className={cn(
          'min-w-0 break-words text-right text-13',
          muted ? 'text-[var(--text-tertiary)]' : 'text-[var(--text-primary)]',
        )}
      >
        {children}
      </span>
    </div>
  );
}

function CapabilityValue({ state, label }: { state: boolean | undefined; label: string }) {
  const Icon = state === true ? Check : state === false ? Minus : CircleHelp;
  return (
    <span className="inline-flex items-center gap-1.5 text-[var(--text-secondary)]">
      <Icon size={13} aria-hidden />
      {label}
    </span>
  );
}

function Section({
  title,
  hint,
  children,
}: {
  title: string;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <section className="pt-5 first:pt-1">
      <div className="flex items-center gap-1.5">
        <h4 className="text-12 font-medium text-[var(--text-secondary)]">{title}</h4>
        {hint && (
          <Tip text={hint} contentClassName="z-[10002]">
            <button
              type="button"
              aria-label={hint}
              className="rounded-full p-1 text-[var(--text-tertiary)] hover:text-[var(--text-primary)]"
            >
              <CircleHelp size={12} aria-hidden />
            </button>
          </Tip>
        )}
      </div>
      <div className="mt-1.5">{children}</div>
    </section>
  );
}

interface Props {
  provider: ProviderView;
  row: UnionModelRow | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** 该行的报价展示（与列表同一份派生结果，避免抽屉自己再算一遍算出别的）。 */
  pricePresentationOf: (agent: AgentKind, model: CatalogModel) => ModelPricePresentation | null;
  /** 准入轴:停用此模型（main 侧 model-disable-store）。 */
  onDisable: (row: UnionModelRow) => void;
  /** 本机 Ollama 专有:删除磁盘上的模型文件。 */
  onDeleteLocal?: (row: UnionModelRow) => void;
  /** 该行当前是否已被停用（用于底部动作区的方向）。 */
  disabled: boolean;
  /** 付费锁定行不给写入入口（与列表行同一判定）。 */
  paymentRequired: boolean;
}

export function ModelAdvancedDrawer({
  provider,
  row,
  open,
  onOpenChange,
  pricePresentationOf,
  onDisable,
  onDeleteLocal,
  disabled,
  paymentRequired,
}: Props) {
  const { t, i18n } = useTranslation();
  const selectionAvailable = provider.connected && !provider.suspended;
  const locale = i18n.resolvedLanguage ?? i18n.language ?? 'en';
  const [priceDialogOpen, setPriceDialogOpen] = useState(false);
  /**
   * 抽屉里三处「复制整份 CustomProviderConfig → 整份写回」的修改（协议、图片/视频能力、
   * 图片输入三态）共用一把锁：它们都以 `provider` prop 为基线，而 provider 快照是异步
   * 刷新的。快照回来前再改一项，第二次请求会带着修改前的旧值把上一项撤销 —— 主进程只
   * 保证串行、不会合并请求体，所以必须在发送侧串行并复用上一次写回的结果。
   * ref 是同步的（同一 tick 内连点也能挡住），state 只用于渲染禁用态。
   */
  const [drawerSaving, setDrawerSaving] = useState(false);
  const drawerSavingRef = useRef(false);
  /** 上一次成功写回的 config 与它派生自的 provider 快照；快照换了对象就丢弃基线。 */
  const pendingConfigRef = useRef<{ base: ProviderView; config: ReturnType<typeof providerViewToCustomProviderConfig> } | null>(null);
  const piCatalogBaselineRef = useRef<{
    providerId: string;
    runtime: NonNullable<ReturnType<typeof providerViewToCustomProviderConfig>['runtimes']['pi']>;
  } | null>(null);
  useEffect(() => {
    if (provider.source !== 'user') {
      piCatalogBaselineRef.current = null;
      return;
    }
    if (piCatalogBaselineRef.current?.providerId !== provider.id) piCatalogBaselineRef.current = null;
    const pi = providerViewToCustomProviderConfig(provider).runtimes.pi;
    if (pi?.piCatalogProviderId) {
      piCatalogBaselineRef.current = { providerId: provider.id, runtime: structuredClone(pi) };
    }
  }, [provider]);
  /**
   * 抽屉内所有整份写回的统一出口：`mutate` 返回 false 表示这次改动无需落盘（直接放弃，
   * 不占用锁）。锁在请求期间保持，成功后把本次写回的 config 记成下一次的基线，
   * 这样快照还没回来时的连续修改会叠加而不是互相覆盖。
   */
  const saveProviderConfig = async (
    mutate: (config: ReturnType<typeof providerViewToCustomProviderConfig>) => boolean,
    ownerAtStart = getDataOwnerGeneration(),
    afterPersisted?: () => Promise<boolean>,
  ) => {
    if (drawerSavingRef.current || !isDataOwnerGenerationCurrent(ownerAtStart)) return false;
    const pending = pendingConfigRef.current;
    const baseline = pending && pending.base === provider ? pending.config : providerViewToCustomProviderConfig(provider);
    /**
     * 每次尝试都在基线的副本上改动：IPC 结果未知之前不能动缓存里的基线。
     * 否则一次失败的协议/能力改动会留在 pendingConfigRef 里，被后续无关保存
     * 一起提交 —— 用户看到的是「保存失败」，实际改动却被写进了下一次请求。
     */
    const config = structuredClone(baseline);
    if (!mutate(config)) return;
    const compensateConfigWrite = async () => {
      try {
        const rollback = await updateCustomProvider(baseline, {}, { source: 'manual-settings' });
        if (rollback.ok && isDataOwnerGenerationCurrent(ownerAtStart)) {
          pendingConfigRef.current = { base: provider, config: structuredClone(baseline) };
        } else {
          pendingConfigRef.current = null;
        }
      } catch {
        pendingConfigRef.current = null;
      }
    };
    drawerSavingRef.current = true;
    setDrawerSaving(true);
    try {
      const result = await updateCustomProvider(config, {}, { source: 'manual-settings' });
      if (!isDataOwnerGenerationCurrent(ownerAtStart)) return false;
      // 失败时不动 pendingConfigRef：这次改动随副本一起丢弃。
      if (!result.ok) { toast.error(t('settings.providers.custom.toast.saveFailed')); return false; }
      // Main invalidates route-bound metadata before persisting. Use that committed
      // snapshot as the next baseline so a quick second edit cannot resurrect stale quotes.
      let snapshot: Awaited<ReturnType<typeof window.electronAPI.maker.listProviders>>;
      try {
        snapshot = await window.electronAPI.maker.listProviders();
      } catch {
        // The config write already committed, but the canonical reread is part
        // of the two-step image declaration save. If it fails, restore the
        // pre-save config before releasing the shared drawer lock so a later
        // control cannot be overwritten by a delayed compensation.
        if (isDataOwnerGenerationCurrent(ownerAtStart)) await compensateConfigWrite();
        toast.error(t('settings.providers.custom.toast.saveFailed'));
        return false;
      }
      if (!isDataOwnerGenerationCurrent(ownerAtStart)) return false;
      const persisted = snapshot.providers.find((item) => item.id === runtimeCustomProviderId(config.id));
      if (persisted) {
        pendingConfigRef.current = {
          base: provider,
          config: providerViewToCustomProviderConfig(persisted),
        };
      } else {
        pendingConfigRef.current = null;
      }
      if (!persisted) {
        // A catalog refresh can recover from failure by publishing an empty list.
        // Require the committed provider to be present before starting step two.
        if (isDataOwnerGenerationCurrent(ownerAtStart)) await compensateConfigWrite();
        toast.error(t('settings.providers.custom.toast.saveFailed'));
        return false;
      }
      return afterPersisted ? await afterPersisted() : true;
    } catch { toast.error(t('settings.providers.custom.toast.saveFailed')); return false; }
    finally { drawerSavingRef.current = false; setDrawerSaving(false); }
  };
  const titleRef = useRef<HTMLHeadingElement>(null);
  // 开关/档位写的是 renderer 本地存储，订阅 version 才能在写后重渲染。
  useModelVisibilityVersion();
  useProviderModelMemoryVersion();

  /**
   * 主展示引擎:该模型可用引擎里的第一个。只读事实(上下文、报价、能力)按它取 ——
   * 同一模型跨引擎的元数据可能不同,抽屉顶部标注了这一点,逐引擎差异在「引擎支持」段展开。
   */
  const chatAgents = useMemo(() => (row?.avail ?? []).filter((agent) => {
    const model = row?.byAgent[agent];
    return model && isAgentSelectableModel(model, { userProvider: provider.source === 'user' });
  }), [row, provider.source]);
  const primaryCandidates = chatAgents?.length ? chatAgents : row?.avail;
  const primaryAgent =
    primaryCandidates?.find((agent) =>
      provider.id === 'openai'
        ? agent === 'codex'
        : provider.id === 'anthropic'
          ? agent === 'claude-code'
          : agent === 'pi',
    ) ?? primaryCandidates?.[0] ?? null;
  const primaryModel = row && primaryAgent ? (row.byAgent[primaryAgent] ?? null) : null;
  const [localModelRepo, setLocalModelRepo] = useState<{ id: string; repo: string } | null>(null);
  const [localConfigurationBlocked, setLocalConfigurationBlocked] = useState(false);
  useEffect(() => {
    let active = true;
    setLocalModelRepo(null);
    setLocalConfigurationBlocked(false);
    if (open && provider.id === MANAGED_LLAMACPP_PROVIDER_ID && primaryModel) {
      const modelId = primaryModel.id;
      void window.electronAPI.maker.llamaCppStatus().then((snapshot) => {
        if (active) setLocalConfigurationBlocked(snapshot.canConfigure === false);
        if (active) setLocalModelRepo(snapshot.models.find((model) => model.id === modelId) ?? null);
      }).catch(() => {});
    }
    return () => { active = false; };
  }, [open, provider.id, primaryModel?.id]);
  const supportsMillionContext = provider.id === MANAGED_LLAMACPP_PROVIDER_ID &&
    !!primaryModel && localModelRepo?.id === primaryModel.id && supportsLlamaCppMillionContext(localModelRepo);
  const maximumContext = provider.id === MANAGED_LLAMACPP_PROVIDER_ID
    ? llamaCppMaxContextSize(localModelRepo?.id === primaryModel?.id && localModelRepo ? localModelRepo : { repo: '' })
    : 100_000_000;

  const contextAgent = primaryAgent && chatAgents.includes(primaryAgent) ? primaryAgent : null;
  const contextModel = contextAgent ? row?.byAgent[contextAgent] : null;

  const contextTarget = useMemo(
    () =>
      contextAgent && contextModel
        ? {
            providerId: provider.id,
            agent: contextAgent,
            modelId: contextModel.id,
            relatedTargets: chatAgents
              .filter((a) => a !== contextAgent)
              .flatMap((agent) => {
                const model = row?.byAgent[agent];
                return model ? [{ providerId: provider.id, agent, modelId: model.id }] : [];
              }),
          }
        : null,
    [contextAgent, contextModel, provider.id, row, chatAgents],
  );
  const ctx = useModelContextLimit(open ? contextTarget : null);
  // Image-input overrides belong to the actual media route. A chat route can
  // share the row but must not receive this image-generation capability write.
  const canEditProtocol = provider.source === 'user' && !provider.auth?.native && !isManagedSidecarProviderId(provider.id);
  const imageInputConfig = primaryModel && provider.source === 'user'
    ? providerViewToCustomProviderConfig(provider) : null;
  const imageInputTargets = primaryModel && imageInputConfig
    ? provider.agents.flatMap(agent => {
        const models = imageInputConfig.runtimes[agent]?.models ?? [];
        const rowId = row?.byAgent[agent]?.id;
        const modelId = rowId && models.some(model => model.id === rowId) ? rowId
          : models.some(model => model.id === primaryModel.id) ? primaryModel.id : null;
        return modelId ? [{ providerId: provider.id, agent, modelId }] : [];
      })
    : [];
  const hasPersistedImageInputModel = imageInputTargets.length > 0;
  const imageAgents = canEditProtocol
    ? provider.agents.filter(agent => provider.routing?.[agent]?.imageApi === 'openai-images')
    : [];
  const imageAgent = imageAgents.length === 1 ? imageAgents[0] : undefined;
  const imageModel = imageAgent ? row?.byAgent[imageAgent] : undefined;
  const mediaCapabilityValue = (model: typeof imageModel, mode: 'image_generation' | 'video_generation') => {
    const config = model?.userModelConfig;
    if (config?.mediaCapabilityEditBaseline) {
      const applied = config.mediaCapabilityEditBaseline.applied;
      return applied === null ? 'default' : applied ? 'edit' : 'generate';
    }
    return config?.mode === mode ? config.modalities?.input.includes('image') ? 'edit' : 'generate' : 'default';
  };
  const imageCapability = mediaCapabilityValue(imageModel, 'image_generation');
  const videoAgents = canEditProtocol
    ? provider.agents.filter(agent => provider.routing?.[agent]?.videoApi === 'xai-videos') : [];
  const videoAgent = videoAgents.length === 1 ? videoAgents[0] : undefined;
  const videoModel = videoAgent ? row?.byAgent[videoAgent] : undefined;
  const mediaTarget = (agent: typeof imageAgent, model: typeof imageModel) => agent && model ? {
    providerId: provider.id, agent, modelId: model.id, relatedTargets: [],
  } : null;
  const imageMediaTarget = mediaTarget(imageAgent, imageModel);
  const videoMediaTarget = mediaTarget(videoAgent, videoModel);
  // The three-state editor updates every saved runtime for this model, including
  // media routes sharing a row with chat. Keep its local overrides in sync.
  const firstImageInputTarget = imageInputTargets.find(target => target.agent === primaryAgent) ?? imageInputTargets[0];
  const imageInputTarget = firstImageInputTarget ? {
    ...firstImageInputTarget,
    relatedTargets: imageInputTargets.filter(target => target !== firstImageInputTarget),
  } : contextTarget ?? imageMediaTarget ?? videoMediaTarget;
  const imageInputOverride = useModelImageInputOverride(open ? imageInputTarget : null);
  const imageMediaOverride = useModelImageInputOverride(open ? imageMediaTarget : null);
  const videoMediaOverride = useModelImageInputOverride(open ? videoMediaTarget : null);
  const videoCapability = mediaCapabilityValue(videoModel, 'video_generation');
  const setImageCapability = async (value: string, kind: 'image' | 'video' = 'image') => {
    const agent = kind === 'image' ? imageAgent : videoAgent;
    const sourceModel = kind === 'image' ? imageModel : videoModel;
    const override = kind === 'image' ? imageMediaOverride : videoMediaOverride;
    if (drawerSavingRef.current || override.loading || !agent || !sourceModel
      || !['default', 'generate', 'edit'].includes(value)) return;
    const ownerAtStart = getDataOwnerGeneration();
    const baseline = pendingConfigRef.current?.base === provider
      ? pendingConfigRef.current.config
      : providerViewToCustomProviderConfig(provider);
    let overrideToWrite: boolean | null | undefined;
    await saveProviderConfig((config) => {
      const model = config.runtimes[agent]?.models.find(item => item.id === sourceModel.id);
      if (!model) return false;
      const saved = model.mediaCapabilityEditBaseline;
      if (value === 'default') {
        if (saved && saved.applied !== null) {
          if (saved.mode === undefined) delete model.mode;
          else model.mode = saved.mode;
          if (saved.modalities === undefined) delete model.modalities;
          else model.modalities = structuredClone(saved.modalities);
          // An independent image input edit made since this control was used wins.
          if (model.supportsImageInput === saved.applied) {
            if (saved.supportsImageInput === undefined) delete model.supportsImageInput;
            else model.supportsImageInput = saved.supportsImageInput;
          }
          if (override.value === saved.applied) overrideToWrite = saved.imageOverride;
          model.mediaCapabilityEditBaseline = { ...saved, applied: null };
        } else {
          // Older edits did not record their baseline. Remove their matching values.
          const applied = model.modalities?.input.includes('image') ?? false;
          delete model.mode;
          delete model.modalities;
          if (model.supportsImageInput === applied) delete model.supportsImageInput;
          if (override.value === applied) overrideToWrite = null;
        }
      } else {
        const applied = value === 'edit';
        if (!saved || saved.applied === null) {
          model.mediaCapabilityEditBaseline = {
            ...(model.mode !== undefined ? { mode: model.mode } : {}),
            ...(model.modalities ? { modalities: structuredClone(model.modalities) } : {}),
            ...(model.supportsImageInput !== undefined ? { supportsImageInput: model.supportsImageInput } : {}),
            imageOverride: override.value,
            applied,
          };
        } else model.mediaCapabilityEditBaseline = { ...saved, applied };
        model.mode = kind === 'image' ? 'image_generation' : 'video_generation';
        model.modalities = { input: applied ? ['text', 'image'] : ['text'], output: [kind] };
        model.supportsImageInput = applied;
        overrideToWrite = applied;
      }
      return true;
    }, ownerAtStart, async () => {
      const overrideSaved = overrideToWrite === undefined || await override.setValue(overrideToWrite, ownerAtStart);
      if (overrideSaved || !isDataOwnerGenerationCurrent(ownerAtStart)) return overrideSaved;
      const rollback = await updateCustomProvider(baseline, {}, { source: 'manual-settings' });
      if (rollback.ok && isDataOwnerGenerationCurrent(ownerAtStart)) {
        pendingConfigRef.current = { base: provider, config: structuredClone(baseline) };
      }
      toast.error(t('settings.providers.custom.toast.saveFailed'));
      return false;
    });
  };
  const setModelApi = async (agent: AgentKind, api: string) => {
    if (drawerSavingRef.current || !canEditProtocol || !row?.byAgent[agent]) return;
    await saveProviderConfig((config) => {
      const runtime = config.runtimes[agent];
      const model = runtime?.models.find(m => m.id === row.byAgent[agent]!.id);
      if (!runtime || !model) return false;
      const choice = row.byAgent[agent]?.availableInterfaces?.find(item => item.profileId === api);
      if (api === 'auto' || choice) {
        model.interfaceId = api;
        delete model.api;
        delete model.piApi;
        delete model.route;
        return true;
      }
      delete model.interfaceId;
      model.api = api as PiModelApi;
      if (agent === 'pi') model.piApi = api as PiModelApi;
      const wire = providerWireProtocolForApi(api);
      if (!wire) return false;
      model.route = {
        baseUrl: providerBaseUrlForApi(model.route?.baseUrl ?? runtime.baseUrl, api),
        wireProtocol: wire,
      };
      return true;
    });
  };


  const [ctxDraft, setCtxDraft] = useState('');
  const ctxDirtyRef = useRef(false);
  const defaultWindow =
    contextAgent === 'codex' && ctx.codexContext
      ? ctx.codexContext.contextWindow
      : (contextModel?.contextWindow ?? 0);
  // The editor guard is not a native request-capacity limit. Keep small/local
  // model windows selectable and never derive this floor from a saved override.
  // Local runtimes own their loaded window; their catalog maximum cannot set an editor floor.
  const modelWindows = chatAgents
    .map((agent) => row?.byAgent[agent]?.contextWindow)
    .filter(
      (window): window is number =>
        typeof window === 'number' && Number.isFinite(window) && window > 0,
    );
  const minimumContextK = isLocalRuntimeBetaProviderId(provider.id)
    ? 1
    : Math.max(1, Math.floor(Math.min(100_000, ...modelWindows) / 1000));
  // A working default (including a heuristic fallback) is not a declared capacity.
  // Codex's native maximum may already contain the user's override, so it
  // cannot establish the provider's declared capacity.
  const routeWindow = supportsMillionContext ? 1_000_000
    : (contextModel ?? primaryModel)?.contextWindowMax
      ?? (primaryModel?.contextWindowVerified === true ? primaryModel.contextWindow : 0);
  const effectiveLimit = ctx.limit ?? (defaultWindow > 0 ? defaultWindow : null);
  useEffect(() => {
    ctxDirtyRef.current = false;
    setCtxDraft('');
    setPriceDialogOpen(false);
  }, [open, primaryAgent, primaryModel?.id, provider.id]);
  useEffect(() => {
    if (ctx.loading || ctxDirtyRef.current) return;
    setCtxDraft(effectiveLimit === null ? '' : String(effectiveLimit));
  }, [ctx.loading, effectiveLimit, open]);
  const parsedTokens = parseContextTokenInput(ctxDraft);
  const ctxInvalid =
    ctxDirtyRef.current &&
    ctxDraft.trim() !== '' &&
    (parsedTokens === null ||
      parsedTokens < minimumContextK * 1000 ||
      parsedTokens > maximumContext);
  const commitCtxDraft = useCallback(() => {
    if (!ctxDirtyRef.current || ctxInvalid || ctx.loading || localConfigurationBlocked) return;
    ctxDirtyRef.current = false;
    void ctx.setLimit(ctxDraft.trim() === '' ? null : parsedTokens);
  }, [ctx, ctxDraft, ctxInvalid, parsedTokens, localConfigurationBlocked]);
  const resetCtx = useCallback(() => {
    if (localConfigurationBlocked) return;
    ctxDirtyRef.current = false;
    setCtxDraft(defaultWindow > 0 ? String(defaultWindow) : '');
    void ctx.reset();
  }, [ctx, defaultWindow, localConfigurationBlocked]);

  if (!row || !primaryAgent || !primaryModel) {
    return (
      <Dialog.Root open={false} onOpenChange={onOpenChange}>
        <Dialog.Portal />
      </Dialog.Root>
    );
  }

  const capabilityModel = primaryModel.mode === 'video_generation' ? videoModel ?? primaryModel : imageModel ?? videoModel ?? primaryModel;
  /** 本地 account override 优先于 provider declaration；两者都未声明才回退目录/名称推断。 */
  const imageInputDeclared = primaryModel.userModelConfig?.supportsImageInput;
  const imageInputValue = imageInputOverride.mixed
    ? 'mixed'
    : imageInputOverride.value !== null
      ? imageInputOverride.value ? 'supported' : 'unsupported'
      : imageInputDeclared === true ? 'supported' : imageInputDeclared === false ? 'unsupported' : 'undeclared';
  /**
   * 保存「支持图片输入」三态声明。写进该 id 存在的每个 runtime —— 同一模型常同时
   * 挂在 pi/cc/codex 下，只写主引擎会让用户在另一个引擎的发图拦截继续读旧值。
   * 置为 `undeclared` 时删除该键，恢复缺省口径（不猜、不写回默认）。
   */
  const setImageInput = async (value: string) => {
    if (drawerSavingRef.current || !['supported', 'unsupported', 'undeclared'].includes(value)) return;
    const ownerAtStart = getDataOwnerGeneration();
    const baseline = pendingConfigRef.current?.base === provider
      ? pendingConfigRef.current.config
      : providerViewToCustomProviderConfig(provider);
    if (baseline.runtimes.pi?.piCatalogProviderId && !piCatalogBaselineRef.current) {
      piCatalogBaselineRef.current = {
        providerId: provider.id,
        runtime: structuredClone(baseline.runtimes.pi),
      };
    }
    const saved = await saveProviderConfig((config) => {
      let touched = false;
      for (const target of imageInputTargets) {
        const model = config.runtimes[target.agent]?.models.find((item) => item.id === target.modelId);
        if (!model) continue;
        if (value === 'supported') {
          model.supportsImageInput = true;
        } else if (value === 'unsupported') {
          model.supportsImageInput = false;
        } else {
          // Keep authored modalities untouched. The tri-state declaration is
          // its own override; deleting it must reveal the exact original set.
          delete model.supportsImageInput;
        }
        // An explicit input choice becomes the value to restore when the
        // media editor returns to the catalog. Equality with its applied value
        // does not establish ownership of this later choice.
        if (model.mediaCapabilityEditBaseline && model.mediaCapabilityEditBaseline.applied !== null) {
          const saved = model.mediaCapabilityEditBaseline;
          if (value === 'undeclared') delete saved.supportsImageInput;
          else saved.supportsImageInput = value === 'supported';
          saved.imageOverride = value === 'undeclared' ? null : value === 'supported';
        }
        touched = true;
      }
      if (value === 'undeclared') {
        const original = piCatalogBaselineRef.current;
        const currentPi = config.runtimes.pi;
        if (original?.providerId === provider.id && currentPi
          && original.runtime.baseUrl.trim().replace(/\/+$/, '') === currentPi.baseUrl.trim().replace(/\/+$/, '')
          && original.runtime.wireProtocol === currentPi.wireProtocol) {
          const withoutDeclaration = (models: typeof currentPi.models) => models.map(({ supportsImageInput: _declared, ...model }) => model);
          if (JSON.stringify(withoutDeclaration(original.runtime.models))
            === JSON.stringify(withoutDeclaration(currentPi.models))) {
            currentPi.piCatalogProviderId = original.runtime.piCatalogProviderId;
          }
        }
      }
      return touched;
    }, ownerAtStart, async () => {
      // Keep the drawer save lock through the override write and compensation so
      // another control cannot persist a newer config that this rollback overwrites.
      const overrideSaved = await imageInputOverride.setValue(value === 'undeclared' ? null : value === 'supported', ownerAtStart);
      if (overrideSaved || !isDataOwnerGenerationCurrent(ownerAtStart)) return overrideSaved;
      const rollback = await updateCustomProvider(baseline, {}, { source: 'manual-settings' });
      if (rollback.ok && isDataOwnerGenerationCurrent(ownerAtStart)) {
        pendingConfigRef.current = { base: provider, config: structuredClone(baseline) };
      }
      toast.error(t('settings.providers.custom.toast.saveFailed'));
      return false;
    });
  };
  const vision = imageModel?.modalities
    ? imageModel.modalities.input.includes('image') ? 'vision' : 'no-vision'
    : primaryModel.supportsImageInput !== undefined
      ? primaryModel.supportsImageInput
        ? 'vision'
        : 'no-vision'
      : primaryModel.modalities
        ? primaryModel.modalities.input.includes('image')
          ? 'vision'
          : 'no-vision'
        : classifyVisionCapability(primaryModel.id);
  const conversational = isAgentSelectableModel(primaryModel, {
    userProvider: provider.source === 'user',
  });
  // Same policy as the unified model selector. Visibility is a user preference,
  // so hiding an engine does not change which compatible engine we recommend.
  const recommendedAgent =
    conversational && !disabled && !paymentRequired
      ? pickRecommendedAgent(
          provider,
          row.id,
          row.avail.filter((agent) => {
            const model = row.byAgent[agent];
            return (
              model &&
              isAgentSelectableModel(model, { userProvider: provider.source === 'user' }) &&
              !model.disabled &&
              model.status !== 'retired' &&
              model.availability !== 'requires_payment'
            );
          }),
        )
      : null;
  const visibilityTargets = row.avail.flatMap((agent) => {
    const model = row.byAgent[agent];
    return model && isAgentSelectableModel(model, { userProvider: provider.source === 'user' }) ? [{ agent, modelId: model.id }] : [];
  });
  const visibilityCustomized = visibilityTargets.some(({ agent, modelId }) =>
    isModelVisibilityCustomized(agent, provider.id, modelId),
  );
  const description = localizedModelDescription(primaryModel, t);
  const price = pricePresentationOf(primaryAgent, primaryModel);
  // Ordinary Gateway chat models carry effective cost; keep their inferred discount.
  const discount =
    (!primaryModel.displayPricing && price?.kind === 'priced' ? price.discount : undefined) ??
    primaryModel.costDiscount;
  const protocols = modelProtocolComparison(provider, row.byAgent);
  const protocolLabel = (api: PiModelApi | null) =>
    api ? MODEL_PROTOCOL_LABEL[api] ?? null : t('settings.providers.models.advanced.undeclared');
  const displayedLimit = ctxDirtyRef.current
    ? ctxDraft.trim() === ''
      ? defaultWindow
      : parsedTokens
    : effectiveLimit;
  const editRouteWindow = routeWindow;
  const overRouteWindow =
    editRouteWindow > 0 &&
    displayedLimit !== null &&
    Number.isFinite(displayedLimit) &&
    displayedLimit > editRouteWindow;

  const efforts = EFFORT_ORDER.filter((effort) =>
    chatAgents.some((a) => row.byAgent[a]?.efforts.includes(effort)),
  );
  const commonEfforts = efforts.filter((intent) => chatAgents.every((agent) => {
    const model = row.byAgent[agent];
    return !model?.efforts.length ||
      clampEffortToSupported(intent, model.efforts) ===
        (getProviderModelEffort(agent, provider.id, model.id) ?? model.defaultEffort);
  }));
  const preferredEffort = conversational
    ? getProviderModelEffort(primaryAgent, provider.id, primaryModel.id) ?? primaryModel.defaultEffort
    : null;
  const effortMixed = efforts.length > 0 && commonEfforts.length === 0;
  const currentEffort = preferredEffort ?? commonEfforts[0] ?? null;
  const shownEfforts = EFFORT_ORDER.filter((effort) =>
    chatAgents.some((agent) => {
      const model = row.byAgent[agent];
      return model?.efforts.includes(effort) || model?.displayEfforts?.includes(effort);
    }),
  );
  const ultrafastSupport = chatAgents.includes('codex')
    ? row.byAgent.codex?.supportsUltrafastMode
    : false;
  /**
   * 推理强度的存储是 per (agent, provider, model) 的。这里按显示轴同一条哲学
   * **一次写该模型全部可用引擎** —— 用户在这个面板里选的是「这个模型默认想多用力」,
   * 同一选择写入全部可调引擎；不支持的档位只做能力适配，不留下另一套旧默认值。
   */
  const applyEffort = (effort: Effort) => {
    if (!efforts.includes(effort)) return;
    for (const agent of chatAgents) {
      const model = row.byAgent[agent];
      if (!model) continue;
      if (!model.efforts.length) continue;
      setProviderModelEffort(agent, provider.id, model.id,
        clampEffortToSupported(effort, model.efforts) as Effort);
    }
  };

  const isLocalOllama = provider.id === MANAGED_OLLAMA_PROVIDER_ID;

  return (
    <>
      <Dialog.Root open={open} onOpenChange={onOpenChange}>
        <Dialog.Portal>
          <Dialog.Overlay
            className={cn(
              'modal-scrim fixed inset-0 z-[10001]',
            )}
          />
          <Dialog.Content
            onPointerDownOutside={(event) => event.preventDefault()}
            className={cn(
              'modal-panel fixed inset-0 z-[10001] m-auto flex h-fit max-h-[calc(100dvh-48px)] w-[800px] max-w-[calc(100vw-32px)] flex-col overflow-hidden',
            )}
            style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
            aria-describedby={undefined}
            onOpenAutoFocus={(event) => {
              event.preventDefault();
              titleRef.current?.focus();
            }}
          >
            <header className="flex shrink-0 items-start gap-3 border-b border-[var(--settings-theme-card-border)] px-5 pb-3 pt-4">
              <div className="min-w-0 flex-1">
                <Dialog.Title
                  ref={titleRef}
                  tabIndex={-1}
                  className="break-words text-15 font-medium text-[var(--text-primary)] outline-none"
                >
                  {localizedModelName(primaryModel.name, t)}
                </Dialog.Title>
                <p className="mt-0.5 truncate text-12 text-[var(--text-tertiary)]">
                  {providerDisplayName(provider, t)}
                </p>
              </div>
              <Dialog.Close
                className="-mr-1 -mt-1 shrink-0 rounded-full p-1.5 text-[var(--text-secondary)] transition-colors hover:bg-[var(--settings-menu-bg-hover)] hover:text-[var(--text-primary)]"
                aria-label={t('settings.providers.models.advanced.close')}
              >
                <X size={16} aria-hidden />
              </Dialog.Close>
            </header>

            <div
              key={`${provider.id}:${primaryModel.id}`}
              className="min-h-0 overflow-y-auto px-5 pb-5 pt-3"
            >
              <div className="grid gap-5 min-[760px]:grid-cols-2 min-[760px]:gap-6">
                <div className="min-w-0">
                  {conversational && (
                    <Section
                      title={t('settings.providers.models.advanced.engines')}
                      hint={t('settings.providers.models.advanced.enginesHint')}
                    >
                      {!selectionAvailable && (
                        <p className="mb-2 text-12 text-[var(--text-secondary)]">
                          {t('settings.providers.models.manage.connectionRequired')}
                        </p>
                      )}
                      {protocols.upstreamApis.length > 0 && <div className="mb-1 flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1 text-11">
                        <span className="text-[var(--text-tertiary)]">
                          {t('settings.providers.models.advanced.protocol.upstream')}
                        </span>
                        <span className="text-[var(--text-secondary)]">
                          {protocols.upstreamApis.map(api => MODEL_PROTOCOL_LABEL[api as PiModelApi] ?? api).join(' · ')}
                        </span>
                      </div>}
                      {provider.agents.map((agent) => {
                        const model = row.byAgent[agent];
                        // Missing catalog membership proves no configured route, not upstream incompatibility.
                        const supported = Boolean(model && isAgentSelectableModel(model, { userProvider: provider.source === 'user' }));
                        const protocol = protocols.forAgent(agent);
                        const compatibility = protocol?.path === 'local';
                        const protocolId = `model-protocol-${agent}`;
                        const notes: string[] = [];
                        if (model) {
                          // 同一模型在不同引擎下的元数据差异如实标出来 —— 这些值来自目录的
                          // perAgent 覆盖，用户看到「Codex 下 272K / 6 档」才知道差异是真的。
                          if (!supportsMillionContext && model.contextWindow > 0 && model.contextWindow !== routeWindow) {
                            notes.push(approxTokens(model.contextWindow));
                          }
                          if (
                            model.supportsFastMode === false &&
                            primaryModel.supportsFastMode === true
                          ) {
                            notes.push(t('settings.providers.models.advanced.engineNoFast'));
                          }
                        }
                        return (
                          <div
                            key={agent}
                            className={cn(
                              'flex min-h-[34px] items-center gap-2.5 border-b border-[var(--settings-theme-card-border)] py-2 last:border-b-0',
                              !supported && 'opacity-50',
                            )}
                          >
                            <span
                              className="inline-flex h-5 w-4 shrink-0 self-start items-center justify-center leading-none"
                              style={{ color: MODEL_HARNESS_COLOR[agent] }}
                              aria-hidden
                            >
                              {AGENT_MARK[agent](14)}
                            </span>
                            <div className="min-w-0 flex-1">
                              <div className="flex min-h-5 flex-wrap items-center gap-x-2 gap-y-1">
                                <span className="text-13 leading-5 text-[var(--text-primary)]">
                                  {AGENT_LABEL[agent]}
                                </span>
                                {agent === recommendedAgent && (
                                  <span className="rounded-full bg-[var(--surface-chip)] px-1.5 py-0.5 text-10 text-[var(--text-tertiary)]">
                                    {t('newChat.modelSelector.unified.recommended')}
                                  </span>
                                )}
                              </div>
                              {protocol && (
                                <p
                                  id={protocolId}
                                  className="mt-0.5 text-11 leading-4 text-[var(--text-tertiary)]"
                                >
                                  {/* Presets follow the catalog; any saved explicit choice, including older api/route-only
                                      ones, keeps its way back to automatic. */}
                                  {canEditProtocol && supported && (!model?.catalogPresetId || model.userModelConfig?.interfaceId ||
                                    model.userModelConfig?.api || model.userModelConfig?.piApi || model.userModelConfig?.route?.wireProtocol) ? (
                                    <DropdownMenu>
                                      <DropdownMenuTrigger asChild>
                                        <button type="button" disabled={drawerSaving}
                                          aria-label={`${AGENT_LABEL[agent]} · ${t('settings.providers.custom.fields.wireProtocol')}`}
                                          className="rounded-full px-2 py-1 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]">
                                          {protocolLabel(protocol.outbound)} <ChevronDown size={12} className="inline" aria-hidden />
                                        </button>
                                      </DropdownMenuTrigger>
                                      <DropdownMenuContent className="z-[10003]" align="start">
                                        <DropdownMenuRadioGroup value={model?.availableInterfaces?.length ? model.userModelConfig?.interfaceId ?? ((model.userModelConfig?.api || model.userModelConfig?.piApi || model.userModelConfig?.route) ? model.selectedInterface?.profileId : 'auto') : protocol.outbound ?? ''}
                                          onValueChange={value => void setModelApi(agent, value)}>
                                          {model?.availableInterfaces?.length ? <>
                                            <DropdownMenuRadioItem value="auto">{t('settings.providers.models.advanced.protocol.automatic')}</DropdownMenuRadioItem>
                                            {model.availableInterfaces.map(item => <DropdownMenuRadioItem key={item.profileId} value={item.profileId}>{protocolLabel(item.api)}</DropdownMenuRadioItem>)}
                                          </> : MODEL_PROTOCOL_OPTIONS.map(([api, label]) => <DropdownMenuRadioItem key={api} value={api}>{label}</DropdownMenuRadioItem>)}
                                        </DropdownMenuRadioGroup>
                                      </DropdownMenuContent>
                                    </DropdownMenu>
                                  ) : protocolLabel(protocol.outbound)}
                                  {/* Only Cindy's local conversion is called out; phone widths put it on its own line. */}
                                  {compatibility && <>
                                    <span className="hidden min-[400px]:inline"> · </span>
                                    <span className="block min-[400px]:inline"><ModelCompatibilityNotice /></span>
                                  </>}
                                </p>
                              )}
                            </div>
                            <span
                              className="min-w-0 max-w-[80px] truncate text-right text-11 text-[var(--text-tertiary)]"
                              title={supported ? notes.join(' · ') : undefined}
                            >
                              {supported ? (
                                notes.join(' · ')
                              ) : (
                                <Tip
                                  contentClassName="z-[10002]"
                                  text={t('settings.providers.models.advanced.engineNotConfigured')}
                                >
                                  <button
                                    type="button"
                                    aria-label={`${AGENT_LABEL[agent]} · ${t('settings.providers.models.advanced.engineNotConfigured')}`}
                                    className="inline-flex rounded-full p-1"
                                  >
                                    <CircleHelp size={13} aria-hidden />
                                  </button>
                                </Tip>
                              )}
                            </span>
                            <span className="inline-flex shrink-0 rounded-full border border-transparent p-0.5">
                              <Switch
                                aria-describedby={protocol ? protocolId : undefined}
                                data-compatibility={compatibility || undefined}
                                checked={
                                  selectionAvailable && supported
                                    ? isModelEnabled(agent, provider.id, model!)
                                    : false
                                }
                                disabled={!supported || paymentRequired || !selectionAvailable}
                                onCheckedChange={async (next) => {
                                  if (!model || !selectionAvailable) return;
                                  if (
                                    await setModelVisibility(agent, provider.id, model.id, next) === false
                                  ) {
                                    toast.error(
                                      t('settings.providers.models.visibilityWriteFailed'),
                                    );
                                  }
                                }}
                                aria-label={`${localizedModelName(primaryModel.name, t)} · ${AGENT_LABEL[agent]}`}
                              />
                            </span>
                          </div>
                        );
                      })}
                      {visibilityCustomized && !paymentRequired && selectionAvailable && (
                        <Button
                          variant="secondary"
                          size="sm"
                          tone="quiet"
                          compact
                          type="button"
                          onClick={async () => {
                            if (!await resetModelVisibilities(provider.id, visibilityTargets))
                              toast.error(t('settings.providers.models.visibilityWriteFailed'));
                          }}
                          className="mt-2"
                        >
                          {t('settings.providers.models.advanced.restoreDefault')}
                        </Button>
                      )}
                    </Section>
                  )}

                  {conversational && shownEfforts.length > 0 && (
                    <Section
                      title={t('settings.providers.models.advanced.defaultEffort')}
                      hint={t('settings.providers.models.advanced.defaultEffortHint')}
                    >
                      <SegmentedControl
                        className="mt-1"
                        fullWidth
                        // Six translated labels exceed a details column. Keep every
                        // level visible instead of hiding Ultra in horizontal overflow.
                        style={shownEfforts.length > 4 ? {
                          display: 'grid',
                          gridTemplateColumns: 'repeat(3, minmax(0, 1fr))',
                          borderRadius: 'var(--radius-xl)',
                        } : undefined}
                        optionClassName={shownEfforts.length > 4 ? '!min-w-0 px-1' : undefined}
                        height={32}
                        optionHeight={24}
                        aria-label={t('settings.providers.models.advanced.defaultEffort')}
                        value={shownEfforts.find((effort) => effort === currentEffort) ?? null}
                        onValueChange={applyEffort}
                        disabled={paymentRequired}
                        options={shownEfforts.map((effort) => ({
                          value: effort,
                          label: t(`effortLevels.${effort}`),
                          disabled: !efforts.includes(effort),
                        }))}
                      />
                      {effortMixed && (
                        <p className="mt-1.5 text-12 text-[var(--text-tertiary)]">
                          {t('settings.providers.models.advanced.effortMixed')}
                        </p>
                      )}
                      {chatAgents.some(
                        (a) =>
                          getProviderModelEffort(a, provider.id, row.byAgent[a]!.id) !== undefined,
                      ) && (
                        <Button
                          variant="secondary"
                          size="sm"
                          tone="quiet"
                          compact
                          type="button"
                          disabled={paymentRequired}
                          onClick={() => {
                            for (const a of chatAgents)
                              clearProviderModelEffort(a, provider.id, row.byAgent[a]!.id);
                          }}
                          className="mt-2"
                        >
                          {t('settings.providers.models.advanced.restoreDefault')}
                        </Button>
                      )}
                    </Section>
                  )}

                  {conversational && (
                    <Section
                      title={t('settings.providers.models.advanced.contextLimit')}
                      hint={t(supportsMillionContext ? 'settings.providers.models.advanced.contextLimitLocalMillionHint' : /^(?:(?:openai-codex|codex|openai|chatgpt)\/)?gpt-/.test(primaryModel.id) && provider.source !== 'user' && ['openai', 'xd'].includes(provider.id)
                        ? 'settings.providers.models.advanced.contextLimitGptHint'
                        : 'settings.providers.models.advanced.contextLimitHint')}
                    >
                      {contextTarget && (
                        <>
                          {localConfigurationBlocked && <p className="text-12 text-[var(--text-secondary)]">{t('settings.providers.llamacpp.ownedElsewhere')}</p>}
                          {supportsMillionContext && (
                            <div className="mt-2 flex gap-2">
                              {[{ label: '256K', tokens: 262144 }, { label: '1M', tokens: 1_000_000 }].map((preset) => (
                                <Button key={preset.tokens} variant={effectiveLimit === preset.tokens ? 'primary' : 'secondary'} compact
                                  aria-pressed={effectiveLimit === preset.tokens}
                                  disabled={paymentRequired || ctx.loading || localConfigurationBlocked}
                                  onClick={() => {
                                    ctxDirtyRef.current = false;
                                    setCtxDraft(String(preset.tokens));
                                    void ctx.setLimit(preset.tokens);
                                  }}
                                >{preset.label}</Button>
                              ))}
                            </div>
                          )}
                          <div className="mt-1 flex flex-wrap items-center gap-2.5">
                            <span
                              className={cn(
                                'inline-flex h-7 items-center gap-1 rounded-full border px-2',
                                overRouteWindow
                                  ? 'border-[var(--warning-fg)]'
                                  : 'border-[var(--settings-theme-card-border)]',
                              )}
                            >
                              <input
                                value={ctxDraft}
                                onChange={(event) => {
                                  ctxDirtyRef.current = true;
                                  setCtxDraft(event.target.value);
                                }}
                                onBlur={commitCtxDraft}
                                onKeyDown={(event) => {
                                  if (event.key === 'Enter') {
                                    event.preventDefault();
                                    event.currentTarget.blur();
                                  }
                                }}
                                aria-invalid={ctxInvalid || undefined}
                                inputMode="text"
                                maxLength={32}
                                disabled={paymentRequired || ctx.loading || localConfigurationBlocked}
                                aria-label={t(
                                  'settings.providers.models.advanced.contextLimitAria',
                                )}
                                className="w-28 bg-transparent text-center text-13 tabular-nums text-[var(--text-primary)] outline-none"
                              />
                              <span className="text-11 text-[var(--text-tertiary)]">tokens</span>
                            </span>
                            <span className="min-w-0 flex-1 text-11 tabular-nums text-[var(--text-tertiary)]">
                              {t('settings.providers.models.advanced.contextLimitRoute', {
                                tokens: formatExactTokens(
                                  !ctxInvalid ? (displayedLimit ?? 0) : (effectiveLimit ?? 0),
                                  locale,
                                ),
                              })}
                            </span>
                            {ctx.isCustomized && (
                              <button
                                type="button"
                                onClick={resetCtx}
                                disabled={paymentRequired || ctx.loading || localConfigurationBlocked}
                                className="shrink-0 text-11 text-[var(--text-tertiary)] transition-colors hover:text-[var(--text-primary)]"
                              >
                                {t('settings.providers.models.advanced.restoreDefault')}
                              </button>
                            )}
                          </div>
                          {(ctxInvalid || ctx.error || ctx.mixed) && (
                            <p role="status" className="mt-1.5 text-12 text-[var(--warning-fg)]">
                              {t(
                                `settings.providers.models.advanced.${ctxInvalid ? 'contextInvalid' : ctx.error ? 'contextWriteFailed' : 'contextMixed'}`,
                                { min: formatExactTokens(minimumContextK * 1000, locale), max: formatExactTokens(maximumContext, locale) },
                              )}
                            </p>
                          )}
                          {overRouteWindow && (
                            <p className="mt-1.5 flex items-start gap-1.5 text-11 leading-[1.5] text-[var(--warning-fg)]">
                              <AlertTriangle size={12} className="mt-0.5 shrink-0" />
                              {t('settings.providers.models.advanced.contextLimitOverWindow')}
                            </p>
                          )}
                        </>
                      )}
                      {ctx.compaction && (
                        <ModelCompactionSettings policy={ctx.compaction}
                          disabled={paymentRequired || ctx.loading || localConfigurationBlocked}
                          onChange={ctx.setCompaction} />
                      )}
                    </Section>
                  )}

                  <Section title={t('settings.providers.models.advanced.spec')}>
                    <Row label={t('settings.providers.models.advanced.contextWindow')}>
                      {routeWindow > 0 ? (
                        <>
                          {formatExactTokens(routeWindow, locale)}
                          <span className="ml-1 text-11 text-[var(--text-tertiary)]">
                            {t('settings.providers.models.advanced.tokensApprox', {
                              approx: approxTokens(routeWindow),
                            })}
                          </span>
                        </>
                      ) : (
                        <span className="text-[var(--text-tertiary)]">
                          {t('settings.providers.models.advanced.catalogMissing')}
                        </span>
                      )}
                    </Row>
                    {primaryModel.maxOutput !== undefined && (
                      <Row label={t('settings.providers.models.advanced.maxOutput')}>
                        {formatExactTokens(primaryModel.maxOutput, locale)}
                      </Row>
                    )}
                  </Section>
                </div>
                <div className="min-w-0 border-t border-[var(--settings-theme-card-border)] pt-4 min-[760px]:border-l min-[760px]:border-t-0 min-[760px]:pl-6 min-[760px]:pt-0">
                  <Section
                    title={t('settings.providers.models.advanced.capability')}
                    hint={t('settings.providers.models.advanced.capabilityHint')}
                  >
                    {imageModel && (
                      <>
                        <Row label={t('settings.providers.models.advanced.imageCapability.label')}>
                          <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                              <button type="button" disabled={drawerSaving || !selectionAvailable || paymentRequired}
                                aria-label={t('settings.providers.models.advanced.imageCapability.label')}
                                className="rounded-full px-2 py-1 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]">
                                {t(`settings.providers.models.advanced.imageCapability.${imageCapability}`)} <ChevronDown size={12} className="inline" aria-hidden />
                              </button>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent className="z-[10003]" align="start">
                              <DropdownMenuRadioGroup value={imageCapability} onValueChange={value => void setImageCapability(value)}>
                                {(['default', 'generate', 'edit'] as const).map(value => (
                                  <DropdownMenuRadioItem key={value} value={value}>{t(`settings.providers.models.advanced.imageCapability.${value}`)}</DropdownMenuRadioItem>
                                ))}
                              </DropdownMenuRadioGroup>
                            </DropdownMenuContent>
                          </DropdownMenu>
                        </Row>
                        <p className="text-12 leading-5 text-[var(--text-tertiary)]">
                          {t('settings.providers.models.advanced.imageCapability.hint', { agent: AGENT_LABEL[imageAgent!] })}
                        </p>
                      </>
                    )}
                    {videoModel && (
                      <>
                        <Row label={t('settings.providers.models.advanced.videoCapability.label')}>
                          <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                              <button type="button" disabled={drawerSaving || !selectionAvailable || paymentRequired}
                                aria-label={t('settings.providers.models.advanced.videoCapability.label')}
                                className="rounded-full px-2 py-1 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]">
                                {t(`settings.providers.models.advanced.videoCapability.${videoCapability}`)} <ChevronDown size={12} className="inline" aria-hidden />
                              </button>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent className="z-[10003]" align="start">
                              <DropdownMenuRadioGroup value={videoCapability} onValueChange={value => void setImageCapability(value, 'video')}>
                                {(['default', 'generate', 'edit'] as const).map(value => (
                                  <DropdownMenuRadioItem key={value} value={value}>{t(`settings.providers.models.advanced.videoCapability.${value}`)}</DropdownMenuRadioItem>
                                ))}
                              </DropdownMenuRadioGroup>
                            </DropdownMenuContent>
                          </DropdownMenu>
                        </Row>
                        <p className="text-12 leading-5 text-[var(--text-tertiary)]">
                          {t('settings.providers.models.advanced.videoCapability.hint', { agent: AGENT_LABEL[videoAgent!] })}
                        </p>
                      </>
                    )}
                    {canEditProtocol && hasPersistedImageInputModel ? (
                      <>
                        {/* 用户自定义供应商：三态声明入口。拦截提示与这行的文案互相引用
                            （PI_IMAGE_INPUT_UNSUPPORTED 指向的就是「支持图片输入」），
                            设置必须真实存在才能自圆其说（#6243）。 */}
                        <Row label={t('settings.providers.custom.fields.modelSupportsImageInput')}>
                          <Select
                            label={t('settings.providers.custom.fields.modelSupportsImageInput')}
                            value={imageInputValue}
                            options={[
                              ...(imageInputOverride.mixed
                                ? [{ value: 'mixed', label: t('settings.providers.models.advanced.imageInputMixed') }]
                                : []),
                              ...(['supported', 'unsupported', 'undeclared'] as const).map((value) => ({
                                value,
                                label: t(`settings.providers.models.advanced.${value}`),
                              })),
                            ]}
                            onValueChange={(value) => void setImageInput(value)}
                            disabled={drawerSaving || imageInputOverride.loading || !selectionAvailable || paymentRequired}
                            className="min-h-8 w-auto px-2"
                          />
                        </Row>
                        <p className="text-12 leading-5 text-[var(--text-tertiary)]">
                          {t('settings.providers.custom.fields.modelSupportsImageInputHelp')}
                        </p>
                      </>
                    ) : (
                    <Row label={t('settings.providers.models.advanced.imageInput')}>
                      {conversational && !isOrganizationManagedProvider(provider) ? (
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <button type="button" disabled={imageInputOverride.loading || localConfigurationBlocked}
                              aria-label={t('settings.providers.models.advanced.imageInput')}
                              className="inline-flex min-h-8 items-center gap-1.5 rounded-full px-2 py-1 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] disabled:opacity-50">
                              {imageInputOverride.mixed
                                ? t('settings.providers.models.advanced.imageInputMixed')
                                : imageInputOverride.value === null
                                  ? <><span>{t('settings.providers.models.advanced.imageCapability.default')}</span><span aria-hidden>·</span><span>{t(`settings.providers.models.advanced.vision.${vision}`)}</span></>
                                  : t(`settings.providers.models.advanced.${imageInputOverride.value ? 'supported' : 'unsupported'}`)}
                              <ChevronDown size={12} aria-hidden />
                            </button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent className="z-[10003]" align="end">
                            <DropdownMenuRadioGroup
                              value={imageInputOverride.mixed ? '' : imageInputOverride.value === null ? 'default' : String(imageInputOverride.value)}
                              onValueChange={(value) => void imageInputOverride.setValue(value === 'default' ? null : value === 'true')}>
                              <DropdownMenuRadioItem value="default">{t('settings.providers.models.advanced.imageCapability.default')}</DropdownMenuRadioItem>
                              <DropdownMenuRadioItem value="true">{t('settings.providers.models.advanced.supported')}</DropdownMenuRadioItem>
                              <DropdownMenuRadioItem value="false">{t('settings.providers.models.advanced.unsupported')}</DropdownMenuRadioItem>
                            </DropdownMenuRadioGroup>
                          </DropdownMenuContent>
                        </DropdownMenu>
                      ) : <span
                        title={
                          capabilityModel.modalities || capabilityModel.supportsImageInput !== undefined
                            ? t('settings.providers.models.advanced.catalogCapabilities')
                            : t(`settings.providers.models.advanced.visionSource.${vision}`)
                        }
                      >
                        <CapabilityValue
                          state={
                            vision === 'vision' ? true : vision === 'no-vision' ? false : undefined
                          }
                          label={t(`settings.providers.models.advanced.vision.${vision}`)}
                        />
                      </span>}
                    </Row>
                    )}
                    {imageInputOverride.error && (
                      <p role="alert" className="text-12 leading-5 text-[var(--error-fg)]">
                        {t('settings.providers.custom.toast.saveFailed')}
                      </p>
                    )}
                    {capabilityModel.modalities &&
                      (['input', 'output'] as const).map((direction) => (
                        <Row
                          key={direction}
                          label={t(`settings.providers.models.advanced.${direction}Modalities`)}
                        >
                          {capabilityModel
                            .modalities![direction].map((modality) =>
                              ['text', 'image', 'audio', 'video', 'file'].includes(modality)
                                ? t(`settings.providers.models.advanced.modalities.${modality}`)
                                : modality,
                            )
                            .join(' · ') || t('settings.providers.models.advanced.undeclared')}
                        </Row>
                      ))}
                    <Row label="Fast" muted>
                      <CapabilityValue
                        state={primaryModel.supportsFastMode}
                        label={t(
                          `settings.providers.models.advanced.${primaryModel.supportsFastMode === true ? 'supported' : primaryModel.supportsFastMode === false ? 'unsupported' : 'undeclared'}`,
                        )}
                      />
                    </Row>
                    <Row label={t('newChat.modelSelector.speed.ultrafast')} muted>
                      <CapabilityValue
                        state={ultrafastSupport}
                        label={t(
                          `settings.providers.models.advanced.${ultrafastSupport === true ? 'supported' : ultrafastSupport === false ? 'unsupported' : 'undeclared'}`,
                        )}
                      />
                    </Row>
                  </Section>

                  <Section title={t('settings.providers.models.advanced.pricing')}>
                    {primaryModel.displayPricing && primaryModel.currency ? (
                      <>
                        {(['input', 'output', 'cacheRead', 'cacheWrite'] as const).map((role) => {
                          const quotes = primaryModel.displayPricing?.summary?.[role];
                          if (!quotes?.length) return null;
                          const components = quotes.map(quote => displayPricingComponent(quote.component));
                          const component = components.every(value => value === components[0]) ? components[0] : undefined;
                          return (
                            <Row
                              key={role}
                              label={component
                                ? t(`newChat.modelSelector.displayPricing.roles.${component}.${role}`)
                                : t(`settings.providers.models.advanced.price.${role === 'cacheWrite' ? 'cacheCreate' : role}`)}
                            >
                              <span className="flex flex-col items-end gap-1">
                                {quotes.map((quote, index) => (
                                  <DisplayPricingQuote
                                    key={index}
                                    quote={quote}
                                    currency={primaryModel.currency!}
                                    costDiscount={discount}
                                    componentLabel={!component && components[index]
                                      ? t(`newChat.modelSelector.displayPricing.components.${components[index]}`)
                                      : undefined}
                                  />
                                ))}
                              </span>
                            </Row>
                          );
                        })}
                      </>
                    ) : price === null ? (
                      <Row label={t('settings.providers.models.advanced.pricingLabel')} muted>
                        {t(
                          provider.access?.kind === 'subscription'
                            ? 'settings.providers.models.subscription'
                            : 'settings.providers.models.advanced.noPricing',
                        )}
                      </Row>
                    ) : price.kind === 'free' ? (
                      <Row label={t('settings.providers.models.advanced.pricingLabel')}>
                        {t('newChat.modelSelector.pricing.free')}
                      </Row>
                    ) : (
                      modelPriceDetailRows(price.current, price.original).map((detail) => (
                        <Row
                          key={detail.kind}
                          label={t(`settings.providers.models.advanced.price.${detail.kind}`)}
                        >
                          {/* 有折扣时给**实付价**，标准价划掉跟在后面：只写标准价再另起一行
                          「折扣 40%」等于让人自己乘一遍，而实付才是他要判断的数。 */}
                          {detail.value}
                          {detail.originalValue && (
                            <span className="ml-1.5 text-11 text-[var(--text-tertiary)] line-through">
                              {detail.originalValue}
                            </span>
                          )}
                          <span className="ml-1 text-11 text-[var(--text-tertiary)]">
                            {t('settings.providers.models.advanced.perMtok')}
                          </span>
                        </Row>
                      ))
                    )}
                    {discount !== undefined && discount > 0 && discount <= 1 && (
                      <Row label={t('settings.providers.models.advanced.discount')}>
                        <span
                          className="inline-flex items-center rounded-full px-2 py-[1px] text-10 font-medium"
                          style={{
                            color: EFFORT_TIER_COLORS.low,
                            backgroundColor: `color-mix(in srgb, ${EFFORT_TIER_COLORS.low} 14%, transparent)`,
                          }}
                        >
                          {`↓${Math.round(discount * 100)}%`}
                        </span>
                      </Row>
                    )}
                    {/* Keep conditions and notes after the primary quotes and their discount. */}
                    {primaryModel.displayPricing && primaryModel.currency &&
                      !isDisplayPricingTableRedundant(primaryModel.displayPricing) && (
                        <div className={primaryModel.displayPricing.summary ? 'pt-3' : undefined}>
                          <DisplayPricingDetails model={primaryModel} />
                        </div>
                      )}
                    {/* 自定义报价:原「⋯」菜单的一项,搬到它真正相关的段落里。
                    XD 网关的价格由服务端定,不给覆盖入口(与 IPC 侧的拒绝一致)。 */}
                    {provider.id !== 'xd' && !isOrganizationManagedProvider(provider) && !paymentRequired && (
                      <button
                        type="button"
                        onClick={() => setPriceDialogOpen(true)}
                        className="mt-2 text-12 text-[var(--text-secondary)] transition-colors hover:text-[var(--text-primary)]"
                      >
                        {t('settings.providers.models.priceOverride.menu')}
                      </button>
                    )}
                  </Section>
                  <Section title={t('settings.providers.models.advanced.identity')}>
                    {description && (
                      <p className="mb-2 text-12 leading-relaxed text-[var(--text-secondary)]">{description}</p>
                    )}
                    <Row label={t('settings.providers.models.advanced.modelId')}>
                      <code className="select-text break-all text-12">{primaryModel.id}</code>
                    </Row>
                    {modelBrand(primaryModel) && (
                      <Row label={t('settings.providers.models.management.brand')} muted>
                        {localizedBrandName(modelBrand(primaryModel)!, t)}
                      </Row>
                    )}
                    {primaryModel.status && primaryModel.status !== 'active' && (
                      <Row label={t('settings.providers.models.advanced.status')} muted>
                        {t(`settings.providers.models.advanced.lifecycle.${primaryModel.status}`)}
                      </Row>
                    )}
                  </Section>
                </div>
              </div>
            </div>

            {/* Missing manufacturer metadata does not make a configured
                outbound protocol unconfirmed. Keep that distinction in
                the manufacturer reference when one is declared. */}
            {!paymentRequired && (
              <div className="flex shrink-0 flex-col gap-2 border-t border-[var(--settings-theme-card-border)] px-5 py-3">
                <Button
                  variant="secondary"
                  size="md"
                  compact
                  type="button"
                  disabled={disabled && !selectionAvailable}
                  onClick={() => onDisable(row)}
                >
                  {disabled
                    ? t('settings.providers.models.enableModel')
                    : t('settings.providers.models.disableModel')}
                </Button>
                {isLocalOllama && onDeleteLocal && (
                  <Button
                    variant="secondary"
                    size="md"
                    tone="danger"
                    compact
                    type="button"
                    onClick={() => onDeleteLocal(row)}
                  >
                    <Trash2 size={13} />
                    {t('settings.providers.local.deleteModel')}
                  </Button>
                )}
              </div>
            )}
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      {priceDialogOpen && (
        <ModelPriceOverrideDialog
          provider={provider}
          row={row}
          open={priceDialogOpen}
          onOpenChange={setPriceDialogOpen}
        />
      )}
    </>
  );
}
