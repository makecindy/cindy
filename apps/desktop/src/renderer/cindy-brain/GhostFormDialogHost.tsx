import * as Dialog from '@radix-ui/react-dialog';
import { displayNameOfStoredModelId } from '@cindy/model-providers';
import { ChevronDown, Plus, Trash2 } from 'lucide-react';
import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { ModelRouteSelector } from '@/components/new-chat/ModelRouteSelector';
import { useTransientModelPickerPreferences } from '@/components/new-chat/modelPickerPreferences';
import { Button } from '@/components/ui/button';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { FormField, type FormFieldControlProps } from '@/components/ui/form-field';
import { Input, Textarea, type TextareaProps } from '@/components/ui/input';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Select } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { Tip } from '@/components/ui/tooltip';
import { resolveModelGroup, useModelGroups } from '@/features/model-groups/modelGroupsClient';
import { useModelPickerAgents } from '@/hooks/useAvailableAgents';
import { useModelRouteDevices } from '@/hooks/useModelRouteDevices';
import { findPluginEngine, usePluginEngines } from '@/hooks/usePluginEngines';
import { usePluginModelPickerEngines } from '@/hooks/usePluginModelPickerEngines';
import { PLUGIN_ENGINE_DEFAULT_MODEL } from '@/lib/pluginEngineSelection';
import { toast } from '@/lib/toast';
import type { Effort } from '@/lib/userPreferences.types';
import { cn } from '@/lib/utils';
import { modelCatalogKey } from '@/../shared/controlledModelCatalog';
import {
  ghostFormMissingRequired,
  type GhostFormAnswer,
  type GhostFormLeafField,
  type GhostFormLeafValue,
  type GhostFormListField,
  type GhostFormListItem,
  type GhostFormModelField,
  type GhostFormSpec,
  type GhostFormValues,
} from '@/../shared/ghostForm';
import type { ModelGroupSelection, ModelGroupsConfig } from '@/../shared/modelGroups';
import {
  isPluginModelPickerRoute,
  type PluginModelPickerRoute,
} from '@/../shared/pluginModelPicker';

/**
 * GhostFormDialogHost —— form 槽的 renderer 落地(2026-11-23)。
 *
 * 插件经管子请主机弹表单(main:formSlot → ghostFormDialogBridge),这里用 Cindy 自己的
 * 弹窗外壳(.modal-scrim / .modal-panel)和标准表单组件把它画出来,遮罩盖住整个窗口。
 *
 * 版式(DESIGN.md §4 Dialog & Modal「Plugin form dialog」,用户裁决 2026-11-23):
 * - 弹窗固定高度,内容多了在正文里滚动,增删条目时弹窗不跟着变高;
 * - 字段是「左标签、右控件」的行,排得齐、占得少;
 * - 列表条目平时收成一行摘要(第一个文本字段作标题,下拉/分段的选中项作副标题),
 *   同时只展开一条编辑;新加的条目自动展开;
 * - 必填项不预留报错空位:点保存时才校验,展开第一条有问题的条目并就地提示。
 *
 * 信任边界(与确认弹窗同款):身份头(图标 + 名字)来自 main 的已装清单;插件给的文案都是
 * main 净化过的纯文本,只作文本节点渲染;点击才是答案,main 只认本窗口的回包并按原表单收口。
 * main 只投获得焦点的那个窗口、全局同时只有一个表单;dismissed = main 那边已按取消结算,这里直接收起。
 * 挂载点:App.tsx 的 ConfirmDialogProvider 内部(额外操作的二次确认要用 useConfirmDialog)。
 */

interface FormRequest {
  requestId: string;
  ghostId: string;
  ghostName: string;
  iconDataUrl?: string;
  spec: GhostFormSpec;
}

async function sendAnswer(requestId: string, answer: GhostFormAnswer): Promise<void> {
  try {
    await window.electronAPI.ghosts?.resolveForm?.(requestId, answer);
  } catch {
    // 回包失败(窗口正在关等):main 侧的窗口关闭监听与超时会按取消兜底。
  }
}

export function GhostFormDialogHost() {
  const [current, setCurrent] = useState<FormRequest | null>(null);
  const currentRef = useRef<FormRequest | null>(null);
  currentRef.current = current;
  /** 已回过答复的请求:同一请求只回一次,迟到的旧回调不再回包。 */
  const answered = useRef(new Set<string>());

  useEffect(() => {
    const api = window.electronAPI.ghosts;
    const offRequest = api?.onFormRequest?.((payload) => {
      if (!payload || typeof payload.requestId !== 'string' || !payload.spec || !Array.isArray(payload.spec.fields)) return;
      // main 全局单飞,正常不会叠;万一叠了,旧的按取消回包,换成新的。
      const previous = currentRef.current;
      if (previous && previous.requestId !== payload.requestId) void sendAnswer(previous.requestId, { outcome: 'cancel' });
      setCurrent(payload);
    });
    const offDismiss = api?.onFormDismissed?.(({ requestId }) => {
      setCurrent((value) => (value && value.requestId === requestId ? null : value));
    });
    return () => {
      offRequest?.();
      offDismiss?.();
      const open = currentRef.current;
      if (open) void sendAnswer(open.requestId, { outcome: 'cancel' });
    };
  }, []);

  if (!current) return null;
  const requestId = current.requestId;
  return (
    <GhostFormDialog
      key={requestId}
      request={current}
      onDone={(answer) => {
        if (answered.current.has(requestId)) return;
        answered.current.add(requestId);
        void sendAnswer(requestId, answer);
        // 只收起自己这一份:旧表单的迟到回调不能关掉之后弹出的新表单。
        setCurrent((value) => (value && value.requestId === requestId ? null : value));
      }}
    />
  );
}

function emptyItem(field: GhostFormListField): GhostFormListItem {
  const item: GhostFormListItem = {};
  for (const inner of field.fields) {
    item[inner.key] =
      inner.type === 'switch' ? false
      : inner.type === 'choice' ? inner.options[0].value
      : inner.type === 'model' ? null
      : '';
  }
  return item;
}

function modelRouteSummary(
  route: PluginModelPickerRoute,
  modelGroups: ModelGroupsConfig,
  pluginEngines: ReturnType<typeof usePluginEngines>,
  fallbackEngineName: string,
): string {
  if (route.modelGroup) {
    const groupName = modelGroups.routes.find((r) => r.id === route.modelGroup)?.name;
    if (groupName) return groupName;
  }
  if (route.agentKind === 'acp') {
    const engine = findPluginEngine(pluginEngines, route.providerId);
    if (route.model === PLUGIN_ENGINE_DEFAULT_MODEL) {
      return engine?.name ?? fallbackEngineName;
    }
    const modelLabel = engine?.models.find((m) => m.id === route.model)?.displayName;
    return modelLabel ?? displayNameOfStoredModelId(route.model);
  }
  return displayNameOfStoredModelId(route.model);
}

/** 条目摘要:第一个单行文本字段作标题;下拉、分段与已选模型的选中项(按字段顺序)作副标题。 */
function itemSummary(
  field: GhostFormListField,
  item: GhostFormListItem,
  modelGroups: ModelGroupsConfig,
  pluginEngines: ReturnType<typeof usePluginEngines>,
  fallbackEngineName: string,
): { title: string; detail: string } {
  const titleField = field.fields.find((inner) => inner.type === 'text');
  const title = titleField && typeof item[titleField.key] === 'string' ? (item[titleField.key] as string).trim() : '';
  const detail = field.fields
    .filter((inner) => inner.type === 'select' || inner.type === 'choice' || inner.type === 'model')
    .map((inner) => {
      if (inner.type === 'select' || inner.type === 'choice') {
        return inner.options.find((option) => option.value === item[inner.key])?.label ?? '';
      }
      const raw = item[inner.key];
      return inner.type === 'model' && isPluginModelPickerRoute(raw)
        ? modelRouteSummary(raw, modelGroups, pluginEngines, fallbackEngineName)
        : '';
    })
    .filter(Boolean)
    .join(' · ');
  return { title, detail };
}

/** 表单里的模型字段:复用统一模型选择器,偏好只留在本弹窗的临时草稿里,不改用户的全局默认。 */
function GhostFormModelFieldControl({
  control,
  field,
  value,
  modelGroupsConfig,
  onChange,
  onResolveGroup,
}: {
  control: FormFieldControlProps;
  field: GhostFormModelField;
  value: PluginModelPickerRoute | null;
  modelGroupsConfig: ModelGroupsConfig;
  onChange: (value: PluginModelPickerRoute | null) => void;
  /** 由表单弹窗承载智能路由解析生命周期，列表条目收起或切换时不会丢弃待完成的选择。 */
  onResolveGroup: (
    selection: ModelGroupSelection,
    context?: { effort?: string; fastMode?: true | 'ultrafast' },
  ) => Promise<boolean>;
}) {
  const route = value && (field.allowRemote || !value.agentDeviceId) ? value : null;
  const isAcpRoute = route?.agentKind === 'acp';
  const builtinVendor = route && route.agentKind !== 'acp' ? route.agentKind : undefined;
  const agentDeviceId = !isAcpRoute && field.allowRemote ? (route?.agentDeviceId ?? null) : null;
  const preferenceStore = useTransientModelPickerPreferences();
  const agents = useModelPickerAgents(
    builtinVendor === 'cc' ? 'claude-code' : (builtinVendor ?? 'codex'),
    modelCatalogKey(agentDeviceId ?? undefined),
  );
  const routeDevices = useModelRouteDevices({
    controlledDeviceId: null,
    leadAgentDeviceId: agentDeviceId,
    sshRemote: !field.allowRemote,
  });
  const agentDeviceName = agentDeviceId
    ? (routeDevices.devices?.find((device) => device.deviceId === agentDeviceId)?.name ?? null)
    : null;

  const toPluginEngineRoute = (selection: {
    providerId: string;
    modelId?: string;
    effort?: string;
    deviceId?: string;
  }): PluginModelPickerRoute => ({
    ...(field.allowRemote && selection.deviceId ? { agentDeviceId: selection.deviceId } : {}),
    agentKind: 'acp',
    providerId: selection.providerId,
    model: selection.modelId || PLUGIN_ENGINE_DEFAULT_MODEL,
    effort: selection.effort ?? '',
    fastMode: false,
  });

  const pluginEngines = usePluginModelPickerEngines({
    enabled: true,
    allowRemote: field.allowRemote,
    active: route,
    onSelect: (selection) => {
      onChange(toPluginEngineRoute(selection));
      return true;
    },
    onSelectEffort: (selection) => {
      onChange(toPluginEngineRoute(selection));
      return true;
    },
  });

  return (
    <div className="min-w-0">
      <ModelRouteSelector
        id={control.id}
        aria-describedby={control['aria-describedby']}
        aria-invalid={control['aria-invalid']}
        aria-required={control['aria-required']}
        error={control.error}
        purpose="one-shot"
        triggerVariant="field"
        popoverSide="bottom"
        sshRemote={!field.allowRemote}
        preferenceStore={preferenceStore}
        ariaContext={field.label}
        placeholder={field.placeholder ?? undefined}
        agentDeviceId={agentDeviceId}
        agentDevice={agentDeviceId ? { deviceId: agentDeviceId, name: agentDeviceName } : null}
        vendorKey={builtinVendor}
        modelId={isAcpRoute ? '' : (route?.model ?? '')}
        effort={isAcpRoute ? ('' as Effort) : ((route?.effort ?? '') as Effort)}
        fastMode={isAcpRoute ? false : (route?.fastMode ?? false)}
        currentProviderId={isAcpRoute ? null : (route?.providerId ?? null)}
        unifiedAgents={agents}
        pluginEngines={pluginEngines}
        modelGroups={{
          config: modelGroupsConfig,
          active:
            route?.modelGroup && modelGroupsConfig.routes.some((r) => r.id === route.modelGroup)
              ? { type: 'route' as const, id: route.modelGroup }
              : null,
          onSelect: (selection) => onResolveGroup(selection),
          onPickMerged: (selection, context) => onResolveGroup(selection, context),
        }}
        {...(field.clearLabel
          ? {
              fallbackOption: {
                active: !route,
                label: field.clearLabel,
                onSelect: () => {
                  onChange(null);
                  return true;
                },
              },
            }
          : {})}
        onModelChange={(modelId) => {
          if (!route || route.agentKind === 'acp') return false;
          onChange({ ...route, model: modelId, modelGroup: undefined });
          return true;
        }}
        onEffortChange={(effort) => {
          if (!route || route.agentKind === 'acp') return false;
          onChange({ ...route, effort });
          return true;
        }}
        onFastModeChange={(fastMode) => {
          if (!route || route.agentKind === 'acp') return false;
          onChange({ ...route, fastMode });
          return true;
        }}
        onProviderChange={(providerId, modelId, reconciledEffort, reconciledFast) => {
          if (!route || route.agentKind === 'acp' || !providerId) return false;
          onChange({
            ...route,
            providerId,
            model: modelId ?? route.model,
            effort: reconciledEffort ?? route.effort,
            fastMode: reconciledFast ?? route.fastMode,
            modelGroup: undefined,
          });
          return true;
        }}
        onUnifiedSelect={({ engine, providerId, modelId, effort, fast, agentDevice }) => {
          onChange({
            ...(field.allowRemote && agentDevice?.deviceId
              ? { agentDeviceId: agentDevice.deviceId }
              : {}),
            agentKind: engine,
            providerId,
            model: modelId,
            effort: effort ?? '',
            fastMode: fast,
          });
          return true;
        }}
      />
    </div>
  );
}

/** 多行字段随内容长高到这个高度(约 10 行),再多就在框里滚动;用户仍可往下拖大。 */
const FORM_TEXTAREA_MAX_HEIGHT = 240;

/**
 * 插件表单的多行字段:至少 2 行,随内容长高到 FORM_TEXTAREA_MAX_HEIGHT,超出后框内滚动。
 * 写法同 GhostCardForm 的 CardTextarea。弹窗宽度变化(换行数随之变化)时重新量;还没布局(宽度为 0)时不量,免得量成 0。
 * 用户拖过(内联高度不再是上次自动设的值)就保留拖出来的高度、不再自动改高,内容超出时框内滚动。
 */
function FormTextarea(props: TextareaProps) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const autoHeight = useRef('');
  useLayoutEffect(() => {
    const input = ref.current;
    if (!input) return;
    const dragged = () => autoHeight.current !== '' && input.style.height !== autoHeight.current;
    const fit = () => {
      if (dragged()) {
        input.style.overflowY = 'auto';
        return;
      }
      if (!input.clientWidth) return;
      input.style.height = 'auto';
      const natural = input.scrollHeight + 2;
      autoHeight.current = `${Math.min(natural, FORM_TEXTAREA_MAX_HEIGHT)}px`;
      input.style.height = autoHeight.current;
      input.style.overflowY = natural > FORM_TEXTAREA_MAX_HEIGHT ? 'auto' : 'hidden';
    };
    fit();
    if (typeof ResizeObserver === 'undefined') return;
    let width = input.clientWidth;
    const observer = new ResizeObserver(() => {
      if (dragged()) {
        fit();
      } else if (input.clientWidth !== width) {
        width = input.clientWidth;
        fit();
      }
    });
    observer.observe(input);
    return () => observer.disconnect();
  }, [props.value]);
  return <Textarea {...props} textareaRef={ref} />;
}

/** 左标签、右控件的一行(FormField 保留 label / 说明 / 报错的关联;报错落在控件下方)。 */
const ROW_CLASS =
  'grid grid-cols-[104px_minmax(0,1fr)] items-start gap-x-3 gap-y-1 [&>div:first-child]:min-h-9 [&>div:first-child]:items-center [&>div:nth-child(3)]:col-start-2 max-[520px]:grid-cols-1 max-[520px]:[&>div:nth-child(3)]:col-start-1';

function GhostFormDialog({ request, onDone }: { request: FormRequest; onDone: (answer: GhostFormAnswer) => void }) {
  const { t } = useTranslation();
  const { confirm } = useConfirmDialog();
  const { spec, ghostName, iconDataUrl } = request;
  const hasModelField = spec.fields.some(
    (field) => field.type === 'model' || (field.type === 'list' && field.fields.some((inner) => inner.type === 'model')),
  );
  const { config: modelGroupsConfig } = useModelGroups(hasModelField);
  const localPluginEngines = usePluginEngines(hasModelField);
  const baseId = useId();
  const [values, setValues] = useState<GhostFormValues>(() => structuredClone(spec.values));
  // 列表条目的稳定 key(增删时其余条目不重建、焦点不乱跳)。
  const nextRowKey = useRef(0);
  const [rowKeys, setRowKeys] = useState<Record<string, number[]>>(() => {
    const keys: Record<string, number[]> = {};
    for (const field of spec.fields) {
      if (field.type !== 'list') continue;
      const items = Array.isArray(spec.values[field.key]) ? (spec.values[field.key] as GhostFormListItem[]) : [];
      keys[field.key] = items.map(() => nextRowKey.current++);
    }
    return keys;
  });
  const rowKeysRef = useRef(rowKeys);
  rowKeysRef.current = rowKeys;
  // 每个列表同时只展开一条;只有一条时直接展开,插件要求先收起(collapsed)时一条也收成摘要行。
  const [expanded, setExpanded] = useState<Record<string, number | null>>(() => {
    const open: Record<string, number | null> = {};
    for (const field of spec.fields) {
      if (field.type !== 'list') continue;
      const keys = rowKeys[field.key] ?? [];
      open[field.key] = keys.length === 1 && !field.collapsed ? keys[0] : null;
    }
    return open;
  });
  const [showErrors, setShowErrors] = useState(false);
  const [confirming, setConfirming] = useState(false);
  // 表单级模型组选路生命周期:按字段槽位记序号与在途集合,列表条目收起/切换不会卸载中断选路,
  // 删除条目或用户改选其他模型时立即取消旧选路并释放保存按钮。
  const resolveSeq = useRef(new Map<string, number>());
  const activeResolves = useRef(new Set<string>());
  const [pendingResolves, setPendingResolves] = useState(0);
  const resolving = pendingResolves > 0;
  // 表单卸载(保存、取消、被 main 撤销)时取消还开着的二次确认,并拦住它的旧回调。
  const lifetime = useRef(new AbortController());
  useEffect(() => {
    const controller = lifetime.current;
    return () => controller.abort();
  }, []);

  const missing = new Set(showErrors ? ghostFormMissingRequired(spec.fields, values) : []);
  const leafId = (key: string) => `${baseId}-${key}`;
  const itemId = (listKey: string, rowKey: number, key: string) => `${baseId}-${listKey}-${rowKey}-${key}`;
  const rowButtonId = (listKey: string, rowKey: number) => `${baseId}-${listKey}-row-${rowKey}`;
  const focusLater = (id: string) => requestAnimationFrame(() => document.getElementById(id)?.focus());

  const cancelSlotResolve = (slotId: string) => {
    resolveSeq.current.set(slotId, (resolveSeq.current.get(slotId) ?? 0) + 1);
    if (activeResolves.current.delete(slotId)) setPendingResolves(activeResolves.current.size);
  };

  const writeLeaf = (key: string, value: GhostFormLeafValue) =>
    setValues((prev) => ({ ...prev, [key]: value }));
  const writeItemLeafByRowKey = (listKey: string, rowKey: number, key: string, value: GhostFormLeafValue) =>
    setValues((prev) => {
      const currentIndex = rowKeysRef.current[listKey]?.indexOf(rowKey) ?? -1;
      if (currentIndex < 0) return prev;
      const items = [...((prev[listKey] as GhostFormListItem[]) ?? [])];
      if (!items[currentIndex]) return prev;
      items[currentIndex] = { ...items[currentIndex], [key]: value };
      return { ...prev, [listKey]: items };
    });

  const setLeaf = (key: string, value: GhostFormLeafValue) => {
    cancelSlotResolve(leafId(key));
    writeLeaf(key, value);
  };
  const setItemLeaf = (listKey: string, rowKey: number, key: string, value: GhostFormLeafValue) => {
    cancelSlotResolve(itemId(listKey, rowKey, key));
    writeItemLeafByRowKey(listKey, rowKey, key, value);
  };

  const resolveGroupForSlot = async (
    slotId: string,
    allowRemote: boolean,
    selection: ModelGroupSelection,
    context: { effort?: string; fastMode?: true | 'ultrafast' } | undefined,
    applyResolved: (route: PluginModelPickerRoute) => void,
  ): Promise<boolean> => {
    const seq = (resolveSeq.current.get(slotId) ?? 0) + 1;
    resolveSeq.current.set(slotId, seq);
    activeResolves.current.add(slotId);
    setPendingResolves(activeResolves.current.size);
    let resolved: Awaited<ReturnType<typeof resolveModelGroup>> | null;
    try {
      resolved = await resolveModelGroup(
        selection,
        context && Object.keys(context).length > 0 ? context : undefined,
        allowRemote ? undefined : { agentDeviceId: null },
      );
    } catch {
      resolved = null;
    } finally {
      if (resolveSeq.current.get(slotId) === seq && activeResolves.current.delete(slotId) && !lifetime.current.signal.aborted) {
        setPendingResolves(activeResolves.current.size);
      }
    }
    if (lifetime.current.signal.aborted || resolveSeq.current.get(slotId) !== seq) return false;
    if (resolved?.outcome !== 'routed' || (!allowRemote && resolved.route.agentDeviceId)) {
      toast.error(t('settings.ghosts.modelPicker.unavailable'));
      return false;
    }
    const isAcp = resolved.route.agentKind === 'acp';
    applyResolved({
      ...(allowRemote && resolved.route.agentDeviceId ? { agentDeviceId: resolved.route.agentDeviceId } : {}),
      agentKind: resolved.route.agentKind,
      providerId: resolved.route.providerId,
      model: isAcp ? (resolved.route.model || PLUGIN_ENGINE_DEFAULT_MODEL) : resolved.route.model,
      effort: resolved.route.effort ?? '',
      fastMode: isAcp ? false : (resolved.route.fastMode ?? false),
      modelGroup: selection.id,
    });
    return true;
  };

  const addItem = (field: GhostFormListField) => {
    const rowKey = nextRowKey.current++;
    const nextKeys = [...(rowKeysRef.current[field.key] ?? []), rowKey];
    rowKeysRef.current = { ...rowKeysRef.current, [field.key]: nextKeys };
    setValues((prev) => ({ ...prev, [field.key]: [...((prev[field.key] as GhostFormListItem[]) ?? []), emptyItem(field)] }));
    setRowKeys(rowKeysRef.current);
    setExpanded((prev) => ({ ...prev, [field.key]: rowKey }));
    focusLater(itemId(field.key, rowKey, field.fields[0].key));
  };
  const removeItem = (field: GhostFormListField, index: number) => {
    const removedRowKey = rowKeysRef.current[field.key]?.[index];
    if (removedRowKey !== undefined) {
      for (const inner of field.fields) {
        if (inner.type === 'model') cancelSlotResolve(itemId(field.key, removedRowKey, inner.key));
      }
    }
    const nextKeys = (rowKeysRef.current[field.key] ?? []).filter((_, i) => i !== index);
    rowKeysRef.current = { ...rowKeysRef.current, [field.key]: nextKeys };
    setValues((prev) => ({ ...prev, [field.key]: ((prev[field.key] as GhostFormListItem[]) ?? []).filter((_, i) => i !== index) }));
    setRowKeys(rowKeysRef.current);
    setExpanded((prev) => ({ ...prev, [field.key]: null }));
    focusLater(`${baseId}-${field.key}-add`);
  };

  const save = () => {
    if (confirming || resolving) return;
    const unfilled = ghostFormMissingRequired(spec.fields, values);
    if (unfilled.length) {
      setShowErrors(true);
      const [listKey, index, key] = unfilled[0].split('.');
      if (key === undefined) {
        focusLater(leafId(listKey));
      } else {
        const rowKey = rowKeys[listKey]?.[Number(index)] ?? -1;
        setExpanded((prev) => ({ ...prev, [listKey]: rowKey }));
        focusLater(itemId(listKey, rowKey, key));
      }
      return;
    }
    onDone({ outcome: 'submit', values });
  };

  const runAction = async () => {
    const action = spec.action;
    if (!action) return;
    const signal = lifetime.current.signal;
    if (action.confirm) {
      setConfirming(true);
      const ok = await confirm({
        title: action.text,
        description: action.confirm,
        confirmText: action.text,
        ...(action.danger ? { confirmVariant: 'destructive' as const } : {}),
      }, signal);
      if (signal.aborted) return;
      setConfirming(false);
      if (!ok) return;
    }
    if (!signal.aborted) onDone({ outcome: 'action' });
  };

  /** 不走 FormField 的控件(分段、开关)也用同一行版式;label 用 id 关联。 */
  const plainRow = (id: string, label: string, control: ReactNode) => (
    <div key={id} className="grid grid-cols-[104px_minmax(0,1fr)] items-center gap-x-3 max-[520px]:grid-cols-1 max-[520px]:gap-y-1">
      <span id={`${id}-label`} className="text-13 font-medium text-[var(--settings-section-title)]">{label}</span>
      <div className="flex min-h-9 min-w-0 items-center">{control}</div>
    </div>
  );

  const renderLeaf = (
    field: GhostFormLeafField,
    value: GhostFormLeafValue | undefined,
    id: string,
    invalid: boolean,
    onChange: (value: GhostFormLeafValue) => void,
    applyResolvedModel?: (route: PluginModelPickerRoute) => void,
  ) => {
    const error = invalid ? t('settings.ghosts.form.required') : undefined;
    switch (field.type) {
      case 'text':
      case 'textarea':
        return (
          <FormField key={id} id={id} label={field.label} hint={field.hint ?? undefined} error={error} required={field.required} className={ROW_CLASS}>
            {(control) =>
              field.type === 'text' ? (
                <Input {...control} surface="ivory" value={typeof value === 'string' ? value : ''} onChange={onChange}
                  placeholder={field.placeholder ?? undefined} maxLength={field.maxLength} />
              ) : (
                <FormTextarea {...control} surface="ivory" rows={2} value={typeof value === 'string' ? value : ''} onChange={onChange}
                  placeholder={field.placeholder ?? undefined} maxLength={field.maxLength} />
              )
            }
          </FormField>
        );
      case 'select':
        return (
          <FormField key={id} id={id} label={field.label} hint={field.hint ?? undefined} error={error} required={field.required} className={ROW_CLASS}>
            {(control) => (
              <Select {...control} width="full" label={field.placeholder ?? field.label} value={typeof value === 'string' ? value : ''}
                options={field.options} onValueChange={onChange} />
            )}
          </FormField>
        );
      case 'choice':
        return plainRow(id, field.label, (
          <SegmentedControl
            aria-label={field.label}
            value={typeof value === 'string' ? value : field.options[0].value}
            onValueChange={onChange}
            // 第一个选项带字段 id,打开时若它是第一个字段就能聚焦到。
            options={field.options.map((option, index) => ({ value: option.value, label: option.label, ...(index === 0 ? { id } : {}) }))}
          />
        ));
      case 'switch':
        return plainRow(id, field.label, (
          <Switch id={id} aria-labelledby={`${id}-label`} checked={value === true} onCheckedChange={(checked) => onChange(checked === true)} />
        ));
      case 'model':
        return (
          <FormField key={id} id={id} label={field.label} hint={field.hint ?? undefined} error={error} required={field.required} className={ROW_CLASS}>
            {(control) => (
              <GhostFormModelFieldControl
                control={control}
                field={field}
                value={isPluginModelPickerRoute(value) ? value : null}
                modelGroupsConfig={modelGroupsConfig}
                onChange={onChange}
                onResolveGroup={(selection, context) =>
                  resolveGroupForSlot(id, field.allowRemote, selection, context, applyResolvedModel ?? onChange)}
              />
            )}
          </FormField>
        );
    }
  };

  const renderList = (field: GhostFormListField) => {
    const items = Array.isArray(values[field.key]) ? (values[field.key] as GhostFormListItem[]) : [];
    const keys = rowKeys[field.key] ?? [];
    return (
      <section key={field.key} className="flex min-w-0 flex-col gap-2" aria-labelledby={`${baseId}-${field.key}-label`}>
        <h3 id={`${baseId}-${field.key}-label`} className="text-13 font-medium text-[var(--settings-section-title)]">
          {field.label}
          {items.length > 0 && <span className="ml-1.5 font-normal text-[var(--text-tertiary)]">{items.length}</span>}
        </h3>
        {field.hint && <p className="text-12 leading-snug text-[var(--form-field-hint)]">{field.hint}</p>}
        {items.map((item, index) => {
          const rowKey = keys[index] ?? index;
          const open = expanded[field.key] === rowKey;
          const summary = itemSummary(
            field,
            item,
            modelGroupsConfig,
            localPluginEngines,
            t('newChat.pluginEngines.genericName'),
          );
          const fallbackTitle = t('settings.ghosts.form.itemTitle', { label: field.itemLabel, index: index + 1 });
          const incomplete = field.fields.some((inner) => missing.has(`${field.key}.${index}.${inner.key}`));
          const head = (
            <span className="flex min-w-0 flex-1 flex-col gap-0.5 text-left">
              <span className={cn('truncate text-13 font-medium', summary.title ? 'text-[var(--settings-section-title)]' : 'text-[var(--text-tertiary)]')}>
                {summary.title || fallbackTitle}
              </span>
              {!open && (incomplete || summary.detail) && (
                <span className={cn('truncate text-12', incomplete ? 'text-[var(--error-fg)]' : 'text-[var(--settings-section-desc)]')}>
                  {incomplete ? t('settings.ghosts.form.incomplete') : summary.detail}
                </span>
              )}
            </span>
          );
          return (
            <div key={rowKey} className="rounded-xl border border-[var(--settings-theme-card-border)] bg-[var(--surface)]">
              <div className="flex min-w-0 items-center gap-2 py-1.5 pl-3 pr-1.5">
                <button
                  id={rowButtonId(field.key, rowKey)}
                  type="button"
                  className="flex min-h-10 min-w-0 flex-1 items-center gap-2 rounded-lg outline-none"
                  aria-expanded={open}
                  onClick={() => setExpanded((prev) => ({ ...prev, [field.key]: open ? null : rowKey }))}
                >
                  {head}
                  <ChevronDown size={16} aria-hidden="true"
                    className={cn('shrink-0 text-[var(--text-tertiary)] transition-transform duration-[var(--motion-fast)] motion-reduce:transition-none', open && 'rotate-180')} />
                </button>
                {open && (
                  <Tip text={t('settings.ghosts.form.removeItem')}>
                    <Button variant="secondary" size="md" className="w-8 shrink-0 px-0"
                      aria-label={t('settings.ghosts.form.removeNamed', { name: summary.title || fallbackTitle })}
                      onClick={() => removeItem(field, index)}>
                      <Trash2 size={14} aria-hidden="true" />
                    </Button>
                  </Tip>
                )}
              </div>
              {open && (
                <div className="flex flex-col gap-3 border-t border-[var(--settings-theme-card-border)] p-3">
                  {field.fields.map((inner) =>
                    renderLeaf(
                      inner,
                      item[inner.key],
                      itemId(field.key, rowKey, inner.key),
                      missing.has(`${field.key}.${index}.${inner.key}`),
                      (value) => setItemLeaf(field.key, rowKey, inner.key, value),
                      (route) => writeItemLeafByRowKey(field.key, rowKey, inner.key, route),
                    ))}
                </div>
              )}
            </div>
          );
        })}
        {items.length < field.maxItems && (
          <Button id={`${baseId}-${field.key}-add`} variant="secondary" className="gap-1.5 self-start" onClick={() => addItem(field)}>
            <Plus size={14} aria-hidden="true" />
            {field.addText ?? t('settings.ghosts.form.addItem')}
          </Button>
        )}
      </section>
    );
  };

  /**
   * 打开时聚焦主要输入:先找顶层文字/下拉,再找展开条目里的第一项,最后才落到开关、分段或「添加」;
   * 列表已加满(没有「添加」按钮)时落到第一条的摘要行,免得焦点留在弹窗外。
   */
  const firstFocusable = () => {
    const isInput = (f: { type: string }) => f.type === 'text' || f.type === 'textarea' || f.type === 'select' || f.type === 'model';
    const topInput = spec.fields.find(isInput);
    if (topInput) return leafId(topInput.key);
    for (const field of spec.fields) {
      if (field.type !== 'list') continue;
      const open = expanded[field.key];
      if (open !== null && open !== undefined) return itemId(field.key, open, (field.fields.find(isInput) ?? field.fields[0]).key);
    }
    const first = spec.fields[0];
    if (first.type !== 'list') return leafId(first.key);
    const firstRow = rowKeys[first.key]?.[0];
    const full = (rowKeys[first.key]?.length ?? 0) >= first.maxItems;
    return full && firstRow !== undefined ? rowButtonId(first.key, firstRow) : `${baseId}-${first.key}-add`;
  };

  return (
    <Dialog.Root open onOpenChange={(open) => { if (!open && !confirming) onDone({ outcome: 'cancel' }); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-modal" />
        <Dialog.Content
          // 打开期间可能再弹全局确认框(额外操作的二次确认),面板与遮罩同在 modal 层,按 DOM 顺序叠放。
          // 固定高度:增删条目时弹窗不跟着变高,正文自己滚动。
          className="modal-panel fixed inset-0 z-modal m-auto flex h-[min(640px,85vh)] w-[min(600px,calc(100vw-32px))] flex-col outline-none [&_button:focus-visible]:outline-none [&_button:focus-visible]:ring-2 [&_button:focus-visible]:ring-[var(--focus-ring)]"
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            document.getElementById(firstFocusable())?.focus();
          }}
          onEscapeKeyDown={(event) => {
            if (confirming || event.isComposing || event.keyCode === 229) event.preventDefault();
          }}
          onPointerDownOutside={(event) => event.preventDefault()}
        >
          <div className="flex shrink-0 flex-col gap-1 p-4 pb-3">
            {/* 身份头:来自已装清单,插件写不了 */}
            <span className="inline-flex min-w-0 items-center gap-1.5">
              {iconDataUrl && <img src={iconDataUrl} alt="" draggable={false} className="h-4 w-4 shrink-0 rounded-[4px] object-cover" />}
              <span className="truncate text-12 font-medium leading-snug text-[var(--text-tertiary)]">{ghostName}</span>
            </span>
            <div className="flex min-w-0 items-baseline gap-2">
              <Dialog.Title className="min-w-0 truncate text-18 font-medium text-[var(--settings-section-title)]">{spec.title}</Dialog.Title>
              {spec.description ? (
                <Dialog.Description className="min-w-0 truncate text-13 text-[var(--settings-section-desc)]">{spec.description}</Dialog.Description>
              ) : (
                <Dialog.Description className="sr-only">{t('settings.ghosts.form.srDescription', { name: ghostName })}</Dialog.Description>
              )}
            </div>
          </div>
          <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto border-y border-[var(--border-default)] px-4 py-4">
            {spec.fields.map((field) =>
              field.type === 'list'
                ? renderList(field)
                : renderLeaf(
                    field,
                    values[field.key] as GhostFormLeafValue | undefined,
                    leafId(field.key),
                    missing.has(field.key),
                    (value) => setLeaf(field.key, value),
                    (route) => writeLeaf(field.key, route),
                  ))}
          </div>
          {/* 额外操作(如「删除关注」)不是提交表单:单独放在底部左侧,取消与保存留在右侧(DESIGN.md §4 Dialog & Modal) */}
          <div className="flex shrink-0 flex-wrap items-center gap-2.5 p-4">
            {spec.action && (spec.action.icon === 'trash' ? (
              // 图标按钮:文案作为悬停提示与读屏名字(DESIGN.md §4 Buttons 的正方形用法)。
              <Tip text={spec.action.text}>
                <Button variant="secondary" size="lg" palette="confirmation" tone={spec.action.danger ? 'danger' : 'default'}
                  className="w-9 shrink-0 px-0" aria-label={spec.action.text} disabled={confirming} onClick={() => void runAction()}>
                  <Trash2 size={16} aria-hidden="true" />
                </Button>
              </Tip>
            ) : (
              <Button variant="secondary" size="lg" palette="confirmation" tone={spec.action.danger ? 'danger' : 'default'}
                disabled={confirming} onClick={() => void runAction()}>
                {spec.action.text}
              </Button>
            ))}
            <div className="ml-auto flex flex-wrap justify-end gap-2.5">
              <Button variant="secondary" size="lg" palette="confirmation" disabled={confirming} onClick={() => onDone({ outcome: 'cancel' })}>
                {spec.cancelText ?? t('settings.ghosts.form.cancel')}
              </Button>
              <Button variant="primary" size="lg" palette="confirmation" className="min-w-[96px]" disabled={confirming || resolving} onClick={save}>
                {spec.submitText ?? t('settings.ghosts.form.save')}
              </Button>
            </div>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
