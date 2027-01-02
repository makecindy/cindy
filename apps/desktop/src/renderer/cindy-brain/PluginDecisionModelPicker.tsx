import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Check, Plug } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { WebviewTag } from 'electron';
import {
  unifiedModelEntries,
  type AgentKind,
  type CatalogModel,
  type ProviderView,
} from '@cindy/model-providers';
import { ErrorNotice } from '@/components/ui/error-notice';
import { COMPOSER_MENU_ROW, menuRowAttrs } from '@/components/ui/menu-row';
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover';
import { Spinner } from '@/components/ui/spinner';
import { ModelIconMark, UNIFIED_COMPACT_PANEL_WIDTH_CLASS } from '@/components/new-chat/ModelSelector';
import { useTransientModelPickerPreferences } from '@/components/new-chat/modelPickerPreferences';
import { UnifiedModelPanel } from '@/components/new-chat/UnifiedModelPanel';
import { buildUnifiedRail } from '@/components/new-chat/unifiedModelSelection';
import { useProviders } from '@/hooks/useProviders';
import { providerDisplayName } from '@/lib/providerDisplayName';
import { cn } from '@/lib/utils';
import { isProviderShareAgentDeviceId } from '../../shared/providerShare';
import type {
  PluginDecisionModelPickerChoice,
  PluginDecisionModelPickerItem,
  PluginDecisionModelPickerPresentation,
} from '../../shared/pluginModelPicker';
import { focusPluginModelPickerOnOpen } from './pluginModelPickerFocus';

const DECISION_AGENTS: readonly AgentKind[] = ['codex', 'claude-code', 'pi'];

function knownDecisionAgent(value: string | undefined): AgentKind {
  return value === 'claude-code' || value === 'pi' ? value : 'codex';
}

function inferredRemoteLogoKind(providerId: string): ProviderView['logoKind'] | undefined {
  if (providerId === 'openai' || providerId.startsWith('openai-sub-')) return 'openai';
  if (providerId === 'anthropic' || providerId.startsWith('anthropic-sub-')) return 'anthropic';
  if (providerId === 'xai') return 'xai';
  if (providerId === 'xd') return 'xd';
  if (providerId === 'deepseek') return 'deepseek';
  if (providerId === 'google' || providerId === 'gemini') return 'google';
  return undefined;
}

function findLiveCatalogModel(
  live: ProviderView | undefined,
  agent: AgentKind,
  modelId: string,
): CatalogModel | undefined {
  const direct = live?.models[agent]?.find((entry) => entry.id === modelId);
  if (direct) return direct;
  if (!live) return undefined;
  for (const list of Object.values(live.models)) {
    const match = list?.find((entry) => entry.id === modelId);
    if (match) return match;
  }
  return undefined;
}

export function buildLocalDecisionProviders(
  items: readonly PluginDecisionModelPickerItem[],
  liveProviders: readonly ProviderView[],
): ProviderView[] {
  const providers = new Map<string, ProviderView>();
  const subscriptionFlags = new Map<string, boolean[]>();
  for (const item of items) {
    if (item.agentDeviceId) continue;
    const live = liveProviders.find((entry) => entry.id === item.providerId);
    let provider = providers.get(item.providerId);
    if (!provider) {
      const base: ProviderView = live
        ? {
            ...live,
            connected: true,
            agents: [],
            routing: {},
            models: {},
          }
        : {
            id: item.providerId,
            name: item.groupName,
            source: item.providerId === 'xd' ? 'builtin' : 'user',
            ...(item.providerId === 'xd' ? { logoKind: 'xd' as const } : {}),
            auth: { method: 'none' },
            connected: true,
            agents: [],
            routing: {},
            models: {},
          };
      provider = base;
      providers.set(item.providerId, provider);
    }
    const agent = knownDecisionAgent(item.agentKind);
    if (!provider.agents.includes(agent)) provider.agents.push(agent);
    provider.routing[agent] = live?.routing?.[agent] ?? provider.routing[agent] ?? {
      upstream: '',
      authStrategy: 'none',
    };
    const models = (provider.models[agent] ??= []);
    if (!models.some((entry) => entry.id === item.model)) {
      const liveModel = findLiveCatalogModel(live, agent, item.model);
      models.push({
        id: item.model,
        name: item.modelName,
        opaqueModelId: true,
        ...(liveModel?.discoveredSource ? { discoveredSource: liveModel.discoveredSource } : {}),
        ...(item.icon || liveModel?.icon ? { icon: item.icon ?? liveModel?.icon } : {}),
        ...(liveModel?.description ? { description: liveModel.description } : {}),
        ...(liveModel?.group ? { group: liveModel.group } : {}),
        contextWindow: 0,
        efforts: [],
        defaultEffort: null,
        mode: 'chat',
        defaultEnabled: true,
      });
    }
    const flags = subscriptionFlags.get(item.providerId) ?? [];
    flags.push(item.subscription);
    subscriptionFlags.set(item.providerId, flags);
  }
  return [...providers.values()].map((provider) => {
    if (provider.access) return provider;
    const flags = subscriptionFlags.get(provider.id) ?? [];
    return flags.length > 0 && flags.every(Boolean)
      ? { ...provider, access: { kind: 'subscription' as const, product: provider.name } }
      : provider;
  });
}

interface RemoteDecisionDeviceGroup {
  deviceId: string;
  deviceName: string;
  shared: boolean;
  providers: ProviderView[];
  providerIds: string[];
  entries: ReturnType<typeof unifiedModelEntries>;
}

export function buildRemoteDecisionGroups(
  items: readonly PluginDecisionModelPickerItem[],
): RemoteDecisionDeviceGroup[] {
  const byDevice = new Map<
    string,
    { deviceName: string; shared: boolean; providers: Map<string, ProviderView>; subscriptionFlags: Map<string, boolean[]> }
  >();
  for (const item of items) {
    if (!item.agentDeviceId) continue;
    let device = byDevice.get(item.agentDeviceId);
    if (!device) {
      device = {
        deviceName: item.deviceName || item.agentDeviceId,
        shared: item.shared === true || isProviderShareAgentDeviceId(item.agentDeviceId),
        providers: new Map(),
        subscriptionFlags: new Map(),
      };
      byDevice.set(item.agentDeviceId, device);
    }
    let provider = device.providers.get(item.providerId);
    if (!provider) {
      const logoKind = inferredRemoteLogoKind(item.providerId);
      provider = {
        id: item.providerId,
        name: item.groupName,
        source: 'user',
        ...(logoKind ? { logoKind } : {}),
        auth: { method: 'none' },
        connected: true,
        agents: ['codex'],
        routing: { codex: { upstream: '', authStrategy: 'none' } },
        models: { codex: [] },
      };
      device.providers.set(item.providerId, provider);
    }
    const models = (provider.models.codex ??= []);
    if (!models.some((entry) => entry.id === item.model)) {
      models.push({
        id: item.model,
        name: item.modelName,
        opaqueModelId: true,
        ...(item.icon ? { icon: item.icon } : {}),
        contextWindow: 0,
        efforts: [],
        defaultEffort: null,
        mode: 'chat',
        defaultEnabled: true,
      });
    }
    const flags = device.subscriptionFlags.get(item.providerId) ?? [];
    flags.push(item.subscription);
    device.subscriptionFlags.set(item.providerId, flags);
  }
  const groups: RemoteDecisionDeviceGroup[] = [];
  for (const [deviceId, device] of byDevice) {
    const providers = [...device.providers.values()].map((provider) => {
      const flags = device.subscriptionFlags.get(provider.id) ?? [];
      return flags.length > 0 && flags.every(Boolean)
        ? { ...provider, access: { kind: 'subscription' as const, product: provider.name } }
        : provider;
    });
    const entries = unifiedModelEntries({
      providers,
      agents: DECISION_AGENTS,
      isVisible: () => true,
      includeHiddenProviders: true,
      scope: 'draft',
    });
    groups.push({
      deviceId,
      deviceName: device.deviceName,
      shared: device.shared,
      providers,
      providerIds: providers.map((provider) => provider.id),
      entries,
    });
  }
  return groups;
}

function matchesDecisionQuery(query: string, fields: readonly (string | undefined)[]): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return fields.some((field) => field?.toLowerCase().includes(needle));
}

export function PluginDecisionModelPickerPopover({
  request,
  onAnswer,
}: {
  request: PluginDecisionModelPickerPresentation;
  onAnswer(
    choice: PluginDecisionModelPickerChoice | null,
    options?: { cleared?: true },
  ): Promise<{ handled: boolean; accepted: boolean }>;
}) {
  const { t } = useTranslation();
  const { providers: liveProviders, providerOrder } = useProviders();
  const preferenceStore = useTransientModelPickerPreferences();
  const [query, setQuery] = useState('');
  const [error, setError] = useState(false);
  const [anchor, setAnchor] = useState<DOMRect>();
  const [panelElement, setPanelElement] = useState<HTMLDivElement | null>(null);
  const settled = useRef(false);
  const lock = useRef<'selection' | 'cancel' | null>(null);
  const answerSequence = useRef(0);
  const answerRef = useRef(onAnswer);
  answerRef.current = onAnswer;
  const railTouched = useRef(false);

  const localProviders = useMemo(
    () => buildLocalDecisionProviders(request.models, liveProviders),
    [request.models, liveProviders],
  );
  const remoteGroups = useMemo(
    () => buildRemoteDecisionGroups(request.models),
    [request.models],
  );
  const remoteModels = useMemo(
    () => request.models.filter((item) => Boolean(item.agentDeviceId)),
    [request.models],
  );
  const initialRemoteBrowse = useMemo(() => {
    const devId = request.initial?.agentDeviceId;
    if (!devId) return null;
    const group = remoteGroups.find((entry) => entry.deviceId === devId);
    if (!group) return null;
    const providerId =
      request.initial?.providerId && group.providerIds.includes(request.initial.providerId)
        ? request.initial.providerId
        : (group.providerIds[0] ?? null);
    return providerId ? { deviceId: group.deviceId, providerId } : null;
  }, [request.initial?.agentDeviceId, request.initial?.providerId, remoteGroups]);
  const [remoteBrowse, setRemoteBrowse] = useState<{ deviceId: string; providerId: string } | null>(
    () => initialRemoteBrowse,
  );
  useEffect(() => {
    if (!railTouched.current && !remoteBrowse && initialRemoteBrowse) {
      setRemoteBrowse(initialRemoteBrowse);
    }
  }, [initialRemoteBrowse, remoteBrowse]);

  useEffect(() => {
    const page = request.pageAnchor;
    if (!page) {
      void answerRef.current(null);
      return;
    }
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

  const answer = useCallback(
    async (
      choice: PluginDecisionModelPickerChoice | null,
      options?: { cleared?: true },
    ): Promise<boolean> => {
      if (settled.current) return true;
      const isCancel = choice === null && !options?.cleared;
      if (lock.current && (!isCancel || lock.current === 'cancel')) return false;
      const sequence = ++answerSequence.current;
      lock.current = isCancel ? 'cancel' : 'selection';
      setError(false);
      try {
        const result = options?.cleared
          ? await answerRef.current(null, options)
          : await answerRef.current(choice);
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
    },
    [],
  );

  const localEntries = useMemo(
    () =>
      unifiedModelEntries({
        providers: localProviders,
        agents: DECISION_AGENTS,
        isVisible: () => true,
        includeHiddenProviders: true,
        scope: 'draft',
      }),
    [localProviders],
  );
  const localRailItems = useMemo(
    () => buildUnifiedRail(localEntries, undefined, providerOrder),
    [localEntries, providerOrder],
  );
  const localProviderLabel = useCallback(
    (providerId: string): string => {
      const provider = localProviders.find((entry) => entry.id === providerId);
      return provider ? providerDisplayName(provider, t) : providerId;
    },
    [localProviders, t],
  );
  const remoteLabelOf = useCallback(
    (deviceId: string, providerId: string): string => {
      const group = remoteGroups.find((entry) => entry.deviceId === deviceId);
      const provider = group?.providers.find((entry) => entry.id === providerId);
      const providerName = provider?.name || providerId;
      if (!group) return providerName;
      if (group.shared) return providerName || group.deviceName;
      return `${providerName} · ${group.deviceName}`;
    },
    [remoteGroups],
  );

  const activeRemoteGroup = useMemo(
    () => (remoteBrowse ? remoteGroups.find((entry) => entry.deviceId === remoteBrowse.deviceId) ?? null : null),
    [remoteBrowse, remoteGroups],
  );
  const panelProviders = remoteBrowse ? (activeRemoteGroup?.providers ?? []) : localProviders;
  const hasSelectedExtra = Boolean(request.extraOptions?.some((option) => option.selected));
  const selected = useMemo(() => {
    if (hasSelectedExtra || !request.initial) return { providerId: null, modelId: '' };
    if (remoteBrowse) {
      if (request.initial.agentDeviceId === remoteBrowse.deviceId) {
        return {
          providerId: request.initial.providerId ?? null,
          modelId: request.initial.model,
        };
      }
      return { providerId: null, modelId: '' };
    }
    if (request.initial.agentDeviceId) return { providerId: null, modelId: '' };
    return {
      providerId: request.initial.providerId ?? null,
      modelId: request.initial.model,
    };
  }, [hasSelectedExtra, remoteBrowse, request.initial]);

  const matchingExtraOptions = useMemo(
    () =>
      (request.extraOptions ?? []).filter((option) =>
        matchesDecisionQuery(query, [option.label, option.description, option.id]),
      ),
    [query, request.extraOptions],
  );
  const matchingRemoteSearchModels = useMemo(() => {
    if (remoteBrowse || !query.trim()) return [];
    return remoteModels.filter((item) =>
      matchesDecisionQuery(query, [item.modelName, item.model, item.groupName, item.deviceName]),
    );
  }, [query, remoteBrowse, remoteModels]);

  const pinnedTopHasRows = matchingExtraOptions.length > 0 || matchingRemoteSearchModels.length > 0;
  const pinnedTop =
    !remoteBrowse && (request.extraOptions?.length || matchingRemoteSearchModels.length > 0) ? (
      <>
        {matchingExtraOptions.length > 0 ? (
          <div role="group" aria-label={t('settings.ghosts.modelPicker.otherOptions')}>
            <div className="flex items-center gap-1.5 px-2.5 pb-1 pt-2 text-12 font-medium leading-[1.33] text-[var(--cmd-palette-item-meta,var(--text-tertiary))]">
              <span className="truncate">{t('settings.ghosts.modelPicker.otherOptions')}</span>
            </div>
            {matchingExtraOptions.map((option) => {
              const choose = () => {
                void answer({ kind: 'extra', id: option.id });
              };
              return (
                <div
                  key={option.id}
                  role="option"
                  aria-selected={option.selected}
                  tabIndex={0}
                  data-decision-extra-option={option.id}
                  data-state={option.selected ? 'checked' : undefined}
                  {...menuRowAttrs()}
                  onClick={choose}
                  onKeyDown={(event) => {
                    if (event.key !== 'Enter' && event.key !== ' ') return;
                    event.preventDefault();
                    choose();
                  }}
                  className={cn(
                    COMPOSER_MENU_ROW,
                    'flex w-full cursor-pointer flex-col px-3 py-2',
                    option.selected && 'bg-sidebar-item-hover data-[menu-active]:bg-transparent',
                  )}
                >
                  <div className="flex items-center gap-2">
                    <span className="flex h-[18px] w-[18px] shrink-0 items-center justify-center">
                      <Plug size={15} aria-hidden className="shrink-0 text-[var(--text-secondary)]" />
                    </span>
                    <span className="min-w-0 flex-1 truncate font-medium leading-5">{option.label}</span>
                    {option.selected ? (
                      <Check size={14} aria-hidden className="shrink-0 text-[var(--text-primary)]" />
                    ) : null}
                  </div>
                  {option.description ? (
                    <div className="truncate pl-[26px] text-12 leading-[1.35] text-[var(--text-tertiary)]">
                      {option.description}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        ) : null}
        {matchingRemoteSearchModels.length > 0 ? (
          <div role="group" aria-label={t('settings.ghosts.modelPicker.remoteSearchResults')}>
            <div className="flex items-center gap-1.5 px-2.5 pb-1 pt-2 text-12 font-medium leading-[1.33] text-[var(--cmd-palette-item-meta,var(--text-tertiary))]">
              <span className="truncate">{t('settings.ghosts.modelPicker.remoteSearchResults')}</span>
            </div>
            {matchingRemoteSearchModels.map((item) => {
              const isSelected =
                !hasSelectedExtra &&
                request.initial?.model === item.model &&
                (request.initial?.providerId ?? '') === item.providerId &&
                (request.initial?.agentDeviceId ?? '') === (item.agentDeviceId ?? '');
              const choose = () => {
                void answer({
                  kind: 'model',
                  model: item.model,
                  providerId: item.providerId,
                  ...(item.agentDeviceId ? { agentDeviceId: item.agentDeviceId } : {}),
                });
              };
              const meta = item.shared
                ? item.groupName
                : item.deviceName
                  ? `${item.groupName} · ${item.deviceName}`
                  : item.groupName;
              return (
                <div
                  key={`${item.agentDeviceId}:${item.providerId}:${item.model}`}
                  role="option"
                  aria-selected={isSelected}
                  tabIndex={0}
                  data-decision-remote-match={`${item.agentDeviceId}:${item.providerId}:${item.model}`}
                  data-state={isSelected ? 'checked' : undefined}
                  {...menuRowAttrs()}
                  onClick={choose}
                  onKeyDown={(event) => {
                    if (event.key !== 'Enter' && event.key !== ' ') return;
                    event.preventDefault();
                    choose();
                  }}
                  className={cn(
                    COMPOSER_MENU_ROW,
                    'flex w-full cursor-pointer flex-col px-3 py-2',
                    isSelected && 'bg-sidebar-item-hover data-[menu-active]:bg-transparent',
                  )}
                >
                  <div className="flex items-center gap-2">
                    <span className="flex h-[18px] w-[18px] shrink-0 items-center justify-center">
                      <ModelIconMark
                        providerId={item.providerId}
                        name={item.modelName}
                        {...(item.icon ? { icon: item.icon } : {})}
                        {...(inferredRemoteLogoKind(item.providerId)
                          ? { logoKind: inferredRemoteLogoKind(item.providerId) }
                          : {})}
                      />
                    </span>
                    <span className="min-w-0 flex-1 truncate font-medium leading-5">{item.modelName}</span>
                    {isSelected ? (
                      <Check size={14} aria-hidden className="shrink-0 text-[var(--text-primary)]" />
                    ) : null}
                  </div>
                  <div className="truncate pl-[26px] text-12 leading-[1.35] text-[var(--text-tertiary)]">
                    {meta}
                  </div>
                </div>
              );
            })}
          </div>
        ) : null}
      </>
    ) : undefined;

  if (!anchor) return null;
  return (
    <Popover
      open
      onOpenChange={(open) => {
        if (!open) void answer(null);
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
        onOpenAutoFocus={focusPluginModelPickerOnOpen}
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
        <div
          ref={setPanelElement}
          data-decision-model-picker="true"
          className={cn(
            'flex min-h-0 grow flex-col',
            'max-h-[min(560px,calc(100vh-120px))]',
            UNIFIED_COMPACT_PANEL_WIDTH_CLASS,
          )}
        >
          <UnifiedModelPanel
            onQueryChange={setQuery}
            query={query}
            providers={panelProviders}
            providerOrder={remoteBrowse ? undefined : providerOrder}
            agents={DECISION_AGENTS}
            scope="draft"
            isVisible={() => true}
            sourceVersion={`${request.requestId}|${remoteBrowse?.deviceId ?? ''}|${remoteBrowse?.providerId ?? ''}|${request.models.length}`}
            selected={selected}
            liveAgentKind={null}
            preferenceStore={preferenceStore}
            providerUsage={remoteBrowse ? null : { deviceId: null }}
            agentFastModeCapable={() => false}
            priceOf={() => null}
            providerLabel={
              remoteBrowse
                ? (providerId: string) => remoteLabelOf(remoteBrowse.deviceId, providerId)
                : localProviderLabel
            }
            effortLabelOf={(_agent, value) => value}
            configurationEnabled={false}
            selectionPolicy="official"
            recordRecentUsage={false}
            rememberView={false}
            sizeFromCatalog
            panelElement={panelElement}
            {...(pinnedTop ? { pinnedTop, pinnedTopHasRows } : {})}
            {...(remoteGroups.length > 0
              ? {
                  remoteSources: {
                    localRailItems,
                    localProviders,
                    localUsageDeviceId: null,
                    localProviderLabel,
                    groups: remoteGroups,
                    labelOf: remoteLabelOf,
                    active: remoteBrowse,
                    ready: true,
                    onActivate: (target) => {
                      railTouched.current = true;
                      if (!target) {
                        setRemoteBrowse(null);
                        return;
                      }
                      const group = remoteGroups.find((entry) => entry.deviceId === target.deviceId);
                      const providerId = target.providerId || group?.providerIds[0] || '';
                      setRemoteBrowse(providerId ? { deviceId: target.deviceId, providerId } : null);
                    },
                  },
                }
              : {})}
            onSelect={(providerId, modelId) =>
              answer({
                kind: 'model',
                model: modelId,
                providerId,
                ...(remoteBrowse ? { agentDeviceId: remoteBrowse.deviceId } : {}),
              })
            }
          />
          {request.remoteLoading ? (
            <div
              role="status"
              data-decision-remote-loading="true"
              className="flex shrink-0 items-center gap-1.5 border-t border-[var(--model-dropdown-border)] px-3 py-1.5 text-12 text-[var(--text-tertiary)]"
            >
              <Spinner size={12} />
              <span className="truncate">{t('settings.ghosts.modelPicker.loadingRemote')}</span>
            </div>
          ) : null}
        </div>
        {error ? (
          <ErrorNotice className="m-3" message={t('settings.ghosts.modelPicker.unavailable')} />
        ) : null}
      </PopoverContent>
    </Popover>
  );
}
