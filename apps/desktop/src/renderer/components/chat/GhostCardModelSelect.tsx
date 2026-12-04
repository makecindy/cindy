import { useMemo, useRef, useState } from 'react';
import { Check } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover';
import { ModelSelectorContent } from '@/components/new-chat/ModelSelector';
import { previewModelGroup, useModelGroups } from '@/features/model-groups/modelGroupsClient';
import type { ModelGroupSelection } from '../../../shared/modelGroups';
import { useTransientModelPickerPreferences } from '@/components/new-chat/modelPickerPreferences';
import { useProviderShareAgentDevices } from '@/features/provider-share/useProviderShareAgentDevices';
import { useModelPickerAgents } from '@/hooks/useAvailableAgents';
import { useSelectableDevices } from '@/hooks/useControllableDevices';
import { usePluginModelPickerEngines } from '@/hooks/usePluginModelPickerEngines';
import { PLUGIN_ENGINE_DEFAULT_MODEL } from '@/lib/pluginEngineSelection';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import type { Effort } from '@/lib/userPreferences.types';
import type { GhostCardModelSelection } from '../../../shared/ghost';

/**
 * 插件卡内的模型下拉框(data-ghost-model-select):锚在被点按钮下方,内容与输入框的
 * 模型选择器同一套,也列出同账号其他电脑和分享来的供应商。选中模型即收起;改推理强度 /
 * 快速模式在收起时一并交回。只改这次的草稿,不写用户自己的模型偏好。
 */
export function GhostCardModelSelect({
  rect,
  initial,
  clearOption,
  onSelect,
  onClose,
}: {
  /** 被点按钮在卡片锚容器内的位置。 */
  rect: { top: number; left: number; width: number; height: number };
  initial: GhostCardModelSelection | null;
  /** 可选顶部恢复默认项（如「跟随当前任务」），点击后直接派发插件声明的 clearAction。 */
  clearOption?: { label: string; selected: boolean; onSelect: () => void };
  onSelect(route: GhostCardModelSelection): void;
  onClose(): void;
}) {
  const { t } = useTranslation();
  const [route, setRoute] = useState(initial);
  const draft = useRef(initial);
  const closed = useRef(false);
  const selectionSequence = useRef(0);
  // A model row was chosen (even the current one): that is a decision to dispatch, unlike an outside click.
  const picked = useRef(false);
  const isAcpRoute = route?.agentKind === 'acp';
  const agentDeviceId = isAcpRoute ? null : (route?.agentDeviceId ?? null);
  const preferenceStore = useTransientModelPickerPreferences();
  const { config: modelGroupsConfig } = useModelGroups();
  const agents = useModelPickerAgents(
    route?.agentKind === 'cc' ? 'claude-code' : (route?.agentKind === 'codex' || route?.agentKind === 'pi' ? route.agentKind : 'codex'),
  );
  // 远程位置与新建任务同一份:在线的同账号电脑(当前选中的离线电脑也保留),加上收到的分享。
  const { devices: selectable } = useSelectableDevices();
  const { devices: shares } = useProviderShareAgentDevices([agentDeviceId]);
  const devices = useMemo(
    () => [
      ...selectable
        .filter((device) => device.online || device.deviceId === agentDeviceId)
        .map(({ deviceId, name }) => ({ deviceId, name })),
      ...shares,
    ],
    [selectable, shares, agentDeviceId],
  );
  const update = (next: GhostCardModelSelection | null) => {
    draft.current = next;
    setRoute(next);
  };
  const toPluginEngineSelection = (selection: {
    providerId: string;
    modelId?: string;
    effort?: string;
    deviceId?: string;
  }): GhostCardModelSelection => ({
    agentKind: 'acp',
    providerId: selection.providerId,
    model: selection.modelId || PLUGIN_ENGINE_DEFAULT_MODEL,
    effort: selection.effort ?? '',
    fastMode: false,
    ...(selection.deviceId ? { agentDeviceId: selection.deviceId } : {}),
  });
  const pluginEngines = usePluginModelPickerEngines({
    enabled: true,
    allowRemote: true,
    active: route,
    onSelect: (selection) => {
      picked.current = true;
      update(toPluginEngineSelection(selection));
      return true;
    },
    onSelectEffort: (selection) => {
      update(toPluginEngineSelection(selection));
      return true;
    },
  });
  const pickGroup = async (selection: ModelGroupSelection): Promise<boolean> => {
    const sequence = ++selectionSequence.current;
    let preview: Awaited<ReturnType<typeof previewModelGroup>> | null;
    try {
      preview = await previewModelGroup(selection);
    } catch {
      preview = null;
    }
    if (closed.current || sequence !== selectionSequence.current) return false;
    if (preview?.outcome !== 'routed') {
      toast.error(t('chat.ghostCall.modelSelectFailed'));
      return false;
    }
    const isAcp = preview.route.agentKind === 'acp';
    picked.current = true;
    update({
      providerId: preview.route.providerId,
      model: isAcp ? (preview.route.model || PLUGIN_ENGINE_DEFAULT_MODEL) : preview.route.model,
      agentKind: preview.route.agentKind,
      effort: preview.route.effort ?? '',
      fastMode: isAcp ? false : (preview.route.fastMode ?? false),
      ...(preview.route.agentDeviceId ? { agentDeviceId: preview.route.agentDeviceId } : {}),
      modelGroup: selection.id,
    });
    return true;
  };
  const close = () => {
    if (closed.current) return;
    closed.current = true;
    const next = draft.current;
    if (next && (picked.current || JSON.stringify(next) !== JSON.stringify(initial))) onSelect(next);
    onClose();
  };
  return (
    <Popover open onOpenChange={(open) => { if (!open) close(); }}>
      <PopoverAnchor asChild>
        <div aria-hidden className="pointer-events-none absolute" style={rect} />
      </PopoverAnchor>
      <PopoverContent
        side="bottom"
        align="start"
        sideOffset={4}
        collisionPadding={8}
        className={cn(
          'flex min-h-0 w-auto max-h-[var(--radix-popover-content-available-height)] flex-col overflow-hidden rounded-xl p-0',
          'border border-[var(--model-dropdown-border)] bg-[var(--model-dropdown-bg)]',
        )}
      >
        {clearOption ? (
          <div className="border-b border-[var(--border-default)] p-1.5">
            <button
              type="button"
              onClick={() => {
                if (closed.current) return;
                closed.current = true;
                clearOption.onSelect();
                onClose();
              }}
              className={cn(
                'flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-13 font-medium transition-colors',
                'hover:bg-[var(--surface-hover-soft)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
                clearOption.selected ? 'text-[var(--text-primary)]' : 'text-[var(--text-secondary)]',
              )}
            >
              <span className="truncate">{clearOption.label}</span>
              {clearOption.selected ? (
                <Check className="h-3.5 w-3.5 shrink-0 text-[var(--text-primary)]" aria-hidden="true" />
              ) : null}
            </button>
          </div>
        ) : null}
        <ModelSelectorContent
          purpose="one-shot"
          preferenceStore={preferenceStore}
          modelId={isAcpRoute ? '' : (route?.model ?? '')}
          currentProviderId={isAcpRoute ? null : (route?.providerId ?? null)}
          vendorKey={route?.agentKind === 'acp' ? undefined : route?.agentKind}
          effort={isAcpRoute ? ('' as Effort) : ((route?.effort ?? '') as Effort)}
          fastMode={isAcpRoute ? false : (route?.fastMode ?? false)}
          unifiedAgents={agents}
          modelGroups={{
            config: modelGroupsConfig,
            active: route?.modelGroup && modelGroupsConfig.routes.some((r) => r.id === route.modelGroup)
              ? { type: 'route', id: route.modelGroup }
              : null,
            onSelect: (selection) => pickGroup(selection),
            onAttach: (selection) => {
              if (!draft.current) return;
              picked.current = true;
              update({ ...draft.current, modelGroup: selection.id });
            },
          }}
          remoteAgent={{ devices, selectedDeviceId: agentDeviceId }}
          pluginEngines={pluginEngines}
          onDismiss={close}
          onModelChange={() => false}
          onEffortChange={(effort) => {
            if (draft.current) update({ ...draft.current, effort });
          }}
          onFastModeChange={(fastMode) => {
            if (draft.current) update({ ...draft.current, fastMode });
          }}
          onUnifiedSelect={({ providerId, modelId, engine, effort, fast, agentDevice }) => {
            picked.current = true;
            update({
              providerId,
              model: modelId,
              agentKind: engine,
              effort: effort ?? '',
              fastMode: fast,
              ...(agentDevice?.deviceId ? { agentDeviceId: agentDevice.deviceId } : {}),
            });
            return true;
          }}
        />
      </PopoverContent>
    </Popover>
  );
}
