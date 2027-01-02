import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { isSharedTaskPeer } from '@cindy/device-link';
import type * as React from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';


import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { getModelsForVendor } from '@/lib/modelDefinitions';
import { formatModelPriceAmount } from '@/lib/modelPriceFormat';
import * as sessionService from '@/lib/sessionService';
import { toast } from '@/lib/toast';
import {
  STATUS_CARD_HOVER_CLOSE_GRACE_MS,
  STATUS_CARD_HOVER_OPEN_DELAY_MS,
  isInRightSidebarTerritory,
  registerStatusBarCard,
  type StatusBarCardHandle,
} from '@/lib/statusBarCards';

import { cn } from '@/lib/utils';
import { handOffTabFromCard, handOffTabIntoCard } from '@/lib/focusTraversal';
import { extractIpcError } from '@/utils/ipcError';
import { useGatewayModelPricing, useReferenceModelPricing } from '@/hooks/useModelPricing';
import { useModelContextLimit } from '@/hooks/useModelContextLimit';
import {
  contextWindowBudgetTierPercent,
  normalizeContextWindowBudget,
  resolveContextWindowBudgetTiers,
} from '../../../shared/sessionContextWindowBudget';
import { resolveRouteContextWindowBounds, resolveShareClientDefaultWindow } from '../../../shared/sessionContextWindow';
import {
  normalizeSessionContextWindowBounds,
  type SessionContextWindowBounds,
} from '../../../shared/sessionContextWindowBounds';
import type { MakerAgentKindWire } from '../../../shared/agentKindConversion';
import { getModelPriceQuote } from '../../../shared/modelPriceQuote';
import type { Catalog } from '@cindy/model-providers';
import type { ModelPriceQuote } from '../../../shared/regionalMoney';
import { providerShareIdOfAgentDeviceId } from '../../../shared/providerShare';
import { PROVIDER_SHARE_RECEIVED_PARAM } from '@/features/provider-share/providerShareNavigation';

export interface ContextWindowBudgetChipProps {
  children: React.ReactNode | ((sharedWindow: number | null) => {
    ringContent: React.ReactNode;
    details: React.ReactNode;
  });
  details?: React.ReactNode;
  onInspect?: () => void;
  onCompact?: () => void;
  sessionId: string;
  useSavedTaskRoute?: boolean;
  contextTokens: number;
  model: string;
  providerId?: string | null;
  agentKind: 'cc' | 'codex' | 'pi';
  providers?: Pick<Catalog, 'providers'> | null;
  deviceId?: string;
  agentDeviceId?: string;
  disabled?: boolean;
  visible?: boolean;
}

function inputPriceAtTokens(quote: ModelPriceQuote | undefined, tokens: number): string | null {
  if (!quote) return null;
  const band = quote.inputTokenPriceBands
    ?.filter((entry) => tokens >= entry.minInputTokens
      && (entry.maxInputTokens === undefined || tokens < entry.maxInputTokens))
    .at(-1);
  const perMtok = band?.inputPerMtok ?? quote.inputPerMtok;
  if (typeof perMtok !== 'number' || !Number.isFinite(perMtok) || perMtok <= 0) return null;
  return formatModelPriceAmount(perMtok, quote.currency);
}

export function ContextWindowBudgetChip({
  children,
  details: staticDetails,
  onInspect,
  onCompact,
  sessionId,
  useSavedTaskRoute = false,
  contextTokens,
  model,
  providerId,
  agentKind,
  providers = null,
  deviceId,
  agentDeviceId,
  disabled = false,
  visible = true,
}: ContextWindowBudgetChipProps) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [committing, setCommitting] = useState(false);
  const [remoteUnsupported, setRemoteUnsupported] = useState(false);
  const activeDeviceIdRef = useRef<string | undefined>(deviceId);
  useEffect(() => {
    activeDeviceIdRef.current = deviceId;
    setRemoteUnsupported(false);
  }, [deviceId]);
  const [cardOpen, setCardOpen] = useState(false);
  const [inRightSidebar, setInRightSidebar] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const cardOpenTimerRef = useRef<number | null>(null);
  const cardCloseTimerRef = useRef<number | null>(null);
  const openedByPointerRef = useRef(false);
  const refreshIfStaleRef = useRef<(() => void) | null>(null);
  const cardPointerInsideRef = useRef(false);
  const cardOpenSourceRef = useRef<'hover' | 'focus'>('hover');
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const cardHandleRef = useRef<StatusBarCardHandle | null>(null);
  const closedByCoordinatorRef = useRef(false);
  const tierRowRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [tierTabStopIndex, setTierTabStopIndex] = useState(0);
  const clearCardTimers = useCallback(() => {
    if (cardOpenTimerRef.current !== null) {
      window.clearTimeout(cardOpenTimerRef.current);
      cardOpenTimerRef.current = null;
    }
    if (cardCloseTimerRef.current !== null) {
      window.clearTimeout(cardCloseTimerRef.current);
      cardCloseTimerRef.current = null;
    }
  }, []);
  useEffect(() => clearCardTimers, [clearCardTimers]);
  const openCard = useCallback((source: 'hover' | 'focus') => {
    if (!visibleRef.current) return;
    clearCardTimers();
    closedByCoordinatorRef.current = false;
    cardOpenSourceRef.current = source;
    refreshIfStaleRef.current?.();
    onInspect?.();
    cardHandleRef.current?.request();
    setCardOpen(true);
  }, [clearCardTimers, onInspect]);
  const closeCard = useCallback(() => {
    clearCardTimers();
    closedByCoordinatorRef.current = false;
    cardHandleRef.current?.release();
    setCardOpen(false);
  }, [clearCardTimers]);
  const scheduleCardOpen = useCallback(() => {
    if (!visibleRef.current) return;
    clearCardTimers();
    cardOpenTimerRef.current = window.setTimeout(() => {
      cardOpenTimerRef.current = null;
      openCard('hover');
    }, STATUS_CARD_HOVER_OPEN_DELAY_MS);
  }, [clearCardTimers, openCard]);
  const scheduleCardClose = useCallback(() => {
    clearCardTimers();
    cardCloseTimerRef.current = window.setTimeout(() => {
      cardCloseTimerRef.current = null;
      closeCard();
    }, STATUS_CARD_HOVER_CLOSE_GRACE_MS);
  }, [clearCardTimers, closeCard]);
  const cancelCardClose = useCallback(() => {
    if (cardCloseTimerRef.current !== null) {
      window.clearTimeout(cardCloseTimerRef.current);
      cardCloseTimerRef.current = null;
    }
  }, []);
  useEffect(() => {
    if (visible) return;
    cardPointerInsideRef.current = false;
    closeCard();
  }, [visible, closeCard]);
  useLayoutEffect(() => {
    if (visible && cardOpen) {
      setInRightSidebar(isInRightSidebarTerritory(triggerRef.current));
    }
  }, [visible, cardOpen]);
  useEffect(() => {
    const handle = registerStatusBarCard('context-window', () => {
      closedByCoordinatorRef.current = true;
      clearCardTimers();
      setCardOpen(false);
    });
    cardHandleRef.current = handle;
    return () => {
      cardHandleRef.current = null;
      handle.unregister();
    };
  }, [clearCardTimers]);
  const gatewayPricing = useGatewayModelPricing();
  const referencePricing = useReferenceModelPricing();

  const makerAgent = agentKind === 'cc' ? 'claude-code' : agentKind;
  const remoteModel = Boolean(deviceId || agentDeviceId);
  const modelEntry = useMemo(
    () => agentDeviceId ? undefined : getModelsForVendor(agentKind, deviceId).find((entry) => entry.id === model),
    [agentKind, agentDeviceId, deviceId, model],
  );
  const routeWindowSource = providerShareIdOfAgentDeviceId(agentDeviceId)
    ? 'share'
    : agentDeviceId
      ? 'remote'
      : 'catalog';
  const catalogBounds = useMemo(
    () => (providers && (agentDeviceId || !deviceId)
      ? resolveRouteContextWindowBounds(providers, makerAgent, providerId, model, routeWindowSource)
      : null),
    [providers, agentDeviceId, deviceId, makerAgent, providerId, model, routeWindowSource],
  );
  const {
    bounds: taskBounds,
    routeKey: budgetScopeKey,
    boundsFetchedAt,
    refresh: refreshBounds,
    refreshIfStale: refreshBoundsIfStale,
  } = useSessionContextWindowBounds(deviceId, sessionId, model, makerAgent, providerId ?? null, agentDeviceId, useSavedTaskRoute);
  const authoritativeBounds = !agentDeviceId && (taskBounds?.defaultWindow || taskBounds?.maxWindow)
    ? taskBounds
    : null;
  useEffect(() => {
    refreshIfStaleRef.current = refreshBoundsIfStale;
    return () => {
      if (refreshIfStaleRef.current === refreshBoundsIfStale) refreshIfStaleRef.current = null;
    };
  }, [refreshBoundsIfStale]);
  const defaultWindow = authoritativeBounds?.defaultWindow
    ?? catalogBounds?.defaultWindow
    ?? (typeof modelEntry?.contextWindow === 'number' && modelEntry.contextWindow > 0
      ? modelEntry.contextWindow
      : null);
  const maxWindow = authoritativeBounds?.maxWindow ?? catalogBounds?.maxWindow ?? null;
  const sharedProviderId = !deviceId ? providerShareIdOfAgentDeviceId(agentDeviceId) : null;
  const limitProviderId = authoritativeBounds?.providerId
    ?? catalogBounds?.providerId
    ?? (remoteModel ? null : providerId ?? null);
  const canReadLocalScopeLimit = Boolean(model && limitProviderId && !deviceId && (!agentDeviceId || sharedProviderId));
  const modelLimitView = useModelContextLimit(
    canReadLocalScopeLimit
      ? {
          agent: makerAgent,
          providerId: limitProviderId!,
          modelId: model,
          ...(sharedProviderId && agentDeviceId ? { agentDeviceId } : {}),
        }
      : null,
  );
  const clientRemoteLimit = sharedProviderId
    && typeof modelLimitView.limit === 'number' && modelLimitView.limit > 0
    ? modelLimitView.limit
    : null;
  const modelLimit = authoritativeBounds
    ? (authoritativeBounds.modelLimit ?? null)
    : (!remoteModel && typeof modelLimitView.limit === 'number' && modelLimitView.limit > 0
      ? modelLimitView.limit
      : null);

  const [optimisticBudget, setOptimisticBudget] = useState<
    { scopeKey: string; value: number | null; confirmedAt: number } | undefined
  >(undefined);
  const storedBudget = useMemo(() => {
    if (optimisticBudget && optimisticBudget.scopeKey === budgetScopeKey) return optimisticBudget.value;
    return normalizeContextWindowBudget(taskBounds?.budget ?? null);
  }, [optimisticBudget, budgetScopeKey, taskBounds?.budget]);
  useEffect(() => {
    if (!optimisticBudget) return;
    if (optimisticBudget.scopeKey !== budgetScopeKey) {
      setOptimisticBudget(undefined);
      return;
    }
    if (normalizeContextWindowBudget(taskBounds?.budget ?? null) === optimisticBudget.value) {
      setOptimisticBudget(undefined);
      return;
    }
    if (boundsFetchedAt >= optimisticBudget.confirmedAt) setOptimisticBudget(undefined);
  }, [optimisticBudget, budgetScopeKey, taskBounds?.budget, boundsFetchedAt]);

  const effectiveWindowsReported = authoritativeBounds?.effectiveWindowsReported === true;
  const {
    defaultTokens: effectiveDefaultWindow,
    percentBase: tierBase,
    options,
    selectedTokens,
  } = useMemo(() => resolveContextWindowBudgetTiers({
    defaultWindow: resolveShareClientDefaultWindow(clientRemoteLimit, defaultWindow, maxWindow),
    maxWindow,
    modelLimit,
    effectiveWindowsReported,
    maxEffectiveWindow: authoritativeBounds?.maxEffectiveWindow ?? null,
    defaultEffectiveWindow: authoritativeBounds?.defaultEffectiveWindow ?? null,
    storedBudget,
  }), [clientRemoteLimit, defaultWindow, maxWindow, modelLimit, effectiveWindowsReported,
    authoritativeBounds?.maxEffectiveWindow, authoritativeBounds?.defaultEffectiveWindow, storedBudget]);

  useEffect(() => {
    if (options.length === 0) return;
    const raw = taskBounds?.budget;
    if (raw !== null && raw !== undefined && raw < 1_000) {
      console.warn('[context-window-budget] ignoring out-of-range saved budget', { budget: raw });
    }
  }, [taskBounds?.budget, options.length]);

  useEffect(() => {
    const checkedIndex = options.findIndex((option) => option.tokens === selectedTokens);
    if (checkedIndex >= 0) setTierTabStopIndex(checkedIndex);
  }, [options, selectedTokens]);

  const hasOptions = effectiveDefaultWindow !== null && options.length > 0 && selectedTokens !== null;

  const agent = agentKind === 'cc' ? 'claude-code' : agentKind;
  const quote = remoteModel
    ? undefined
    : getModelPriceQuote(gatewayPricing, providerId, model, agent)
      ?? getModelPriceQuote(referencePricing, providerId, model, agent);

  const handleTierKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    const rows = tierRowRefs.current.filter((row): row is HTMLButtonElement => row !== null);
    if (rows.length === 0) return;
    const activeIndex = rows.findIndex((row) => row === document.activeElement);
    const checkedIndex = options.findIndex((option) => option.tokens === selectedTokens);
    const base = activeIndex >= 0 ? activeIndex : checkedIndex >= 0 ? checkedIndex : tierTabStopIndex;
    let next: number | null = null;
    if (event.key === 'ArrowDown' || event.key === 'ArrowRight') next = base + 1;
    else if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') next = base - 1;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = rows.length - 1;
    if (next === null) return;
    event.preventDefault();
    const wrapped = ((next % rows.length) + rows.length) % rows.length;
    setTierTabStopIndex(wrapped);
    rows[wrapped].focus();
  };
  const shrinkWarning = selectedTokens !== null && selectedTokens < contextTokens && contextTokens > 0;

  const commit = async (tokens: number): Promise<void> => {
    const next = tokens === effectiveDefaultWindow ? null : tokens;
    if (committing) return;
    setCommitting(true);
    try {
      let current = storedBudget;
      if (next === storedBudget) {
        const fresh = await queryAuthoritativeBounds(deviceId, sessionId, useSavedTaskRoute ? undefined : {
          agent: makerAgent, providerId: providerId ?? null, model,
        }, agentDeviceId).catch(() => null);
        if (fresh) current = normalizeContextWindowBudget(fresh.budget);
      }
      if (next === current) return;

      if (deviceId) {
        await window.electronAPI.deviceLink.invoke(deviceId, 'maker:set-context-window-budget', [
          sessionId,
          next,
        ]);
      } else {
        await sessionService.update(sessionId, { contextWindowBudget: next });
      }
      setOptimisticBudget({ scopeKey: budgetScopeKey, value: next, confirmedAt: Date.now() });
      refreshBounds();
    } catch (error) {
      const unsupported = extractIpcError(error)?.code === 'DEVICE_LINK_CHANNEL_NOT_ALLOWED';
      if (unsupported && activeDeviceIdRef.current === deviceId) setRemoteUnsupported(true);
      toast.error(
        unsupported
          ? t('ccAgent.contextWindowBudget.remoteUnsupported')
          : t('ccAgent.contextWindowBudget.saveFailed'),
      );
      console.warn('[context-window-budget] save failed', {
        sessionId,
        remote: Boolean(deviceId),
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setCommitting(false);
    }
  };

  const isDisabled = disabled || committing || remoteUnsupported;
  const { ringContent, details } = typeof children === 'function'
    ? children(sharedProviderId ? selectedTokens : null)
    : { ringContent: children, details: staticDetails };

  return (
    <Popover
      modal={false}
      open={visible && cardOpen}
      onOpenChange={(open) => {
        if (open) {
          if (!visibleRef.current) return;
          if (!cardPointerInsideRef.current) cardOpenSourceRef.current = 'focus';
          refreshBoundsIfStale();
          onInspect?.();
          cardHandleRef.current?.request();
          setCardOpen(true);
          return;
        }
        closeCard();
      }}
    >
      <PopoverTrigger asChild>
        <button
          ref={triggerRef}
          type="button"
          aria-disabled={isDisabled || undefined}
          data-context-window-budget-chip
          onPointerDown={() => { openedByPointerRef.current = true; }}
          onKeyDown={(event) => {
            openedByPointerRef.current = false;
            if (event.key === 'Tab' && handOffTabIntoCard(contentRef.current, event)) {
              event.preventDefault();
              event.stopPropagation();
            }
          }}
          onClick={(event) => {
            event.preventDefault();
            openCard(openedByPointerRef.current ? 'hover' : 'focus');
          }}
          onPointerEnter={() => {
            cardPointerInsideRef.current = true;
            scheduleCardOpen();
          }}
          onPointerLeave={() => {
            cardPointerInsideRef.current = false;
            scheduleCardClose();
          }}
          aria-label={t('ccAgent.contextWindowBudget.triggerLabel', {
            window: selectedTokens === null ? '—' : formatTokenCount(selectedTokens),
          })}
          className={cn(
            'inline-flex h-6 shrink-0 items-center gap-1 rounded-full text-12 font-medium leading-none tabular-nums',
            'text-[var(--msg-tool-card-chevron)] transition-colors hover:text-foreground',
            'focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
            isDisabled && 'cursor-default opacity-50',
          )}
        >
          {ringContent}
        </button>
      </PopoverTrigger>
      <PopoverContent
        ref={contentRef}
        data-rsb-territory={inRightSidebar ? '' : undefined}
        align="end"
        side="top"
        sideOffset={8}
        className="max-h-[var(--radix-popover-content-available-height)] w-[340px] max-w-[calc(100vw-24px)] overflow-y-auto p-4"
        onKeyDownCapture={(event) => {
          if (event.key !== 'Tab') return;
          const cardRoot = event.currentTarget;
          if (!(cardRoot instanceof HTMLElement)) return;
          if (handOffTabFromCard(cardRoot, event, triggerRef.current)) {
            event.preventDefault();
            event.stopPropagation();
          }
        }}
        onOpenAutoFocus={(event) => {
          if (cardOpenSourceRef.current === 'hover') event.preventDefault();
        }}
        onCloseAutoFocus={(event) => {
          const closedByCoordinator = closedByCoordinatorRef.current;
          closedByCoordinatorRef.current = false;
          if (!visibleRef.current || closedByCoordinator || cardOpenSourceRef.current === 'hover' || openedByPointerRef.current) {
            event.preventDefault();
          }
        }}
        onPointerEnter={() => {
          cardPointerInsideRef.current = true;
          cancelCardClose();
        }}
        onPointerLeave={() => {
          cardPointerInsideRef.current = false;
          scheduleCardClose();
        }}
      >
        {details && (
          <div className="text-12 leading-[1.5] text-[var(--text-secondary)]">
            {details}
          </div>
        )}
        {onCompact && (
          <div className="mt-4 border-t border-[var(--border-default)] pt-3">
            <button
              type="button"
              className="rounded-full border border-[var(--border-default)] px-3 py-1.5 text-12 font-medium text-[var(--text-primary)] hover:bg-sidebar-item-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
              onClick={() => { closeCard(); onCompact(); }}
            >
              {t('ccAgent.contextRingPanel.compact')}
            </button>
            <p className="mt-2 text-12 leading-relaxed text-[var(--text-secondary)]">{t('ccAgent.contextRingPanel.compactHelp')}</p>
          </div>
        )}
        {hasOptions && (
          <details className="group mt-4 border-t border-[var(--border-default)] pt-3" data-context-window-options>
            <summary className="flex cursor-pointer list-none items-center justify-between gap-2 rounded-lg py-1 text-12 font-medium text-[var(--text-secondary)] outline-none hover:text-[var(--text-primary)] focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] [&::-webkit-details-marker]:hidden">
              <span>{t('ccAgent.contextRingPanel.adjust')}</span>
              <span className="flex items-center gap-2 tabular-nums">
                {formatTokenCount(selectedTokens!)}
                <span aria-hidden="true" className="transition-transform group-open:rotate-90">›</span>
              </span>
            </summary>
            <div className="pb-2 pt-2">
              <p className="text-12 font-medium text-[var(--text-primary)]">{t('ccAgent.contextRingPanel.taskScope')}</p>
              <p className="mt-0.5 text-12 font-normal leading-[1.5] text-[var(--text-secondary)]">
                {t('ccAgent.contextWindowBudget.menuHint')}
              </p>
              <p className="mt-1 text-12 leading-relaxed text-[var(--text-secondary)]">{t('ccAgent.contextRingPanel.costHint')}</p>
              {deviceId && !agentDeviceId && !authoritativeBounds && (
                <p className="mt-0.5 text-12 font-normal leading-[1.5] text-[var(--text-secondary)]">
                  {t('ccAgent.contextWindowBudget.remoteTightenOnly')}
                </p>
              )}
              {disabled && (
                <p className="mt-0.5 text-12 font-normal leading-[1.5] text-[var(--text-secondary)]">
                  {t('ccAgent.contextWindowBudget.readOnlyHint')}
                </p>
              )}
              {remoteUnsupported && (
                <p className="mt-0.5 text-12 font-normal leading-[1.5] text-[var(--text-secondary)]">
                  {t('ccAgent.contextWindowBudget.remoteUnsupported')}
                </p>
              )}
            </div>
            <div role="radiogroup" aria-label={t('ccAgent.contextWindowBudget.menuTitle')} onKeyDown={handleTierKeyDown}>
              {options.map((option, index) => {
                const price = inputPriceAtTokens(quote, option.tokens);
                return (
                  <TierRow
                    key={`${option.kind}-${option.tokens}`}
                    tokens={option.tokens}
                    checked={option.tokens === selectedTokens}
                    disabled={isDisabled}
                    onSelect={() => void commit(option.tokens)}
                    tabIndex={index === tierTabStopIndex ? 0 : -1}
                    buttonRef={(node) => {
                      tierRowRefs.current[index] = node;
                    }}
                    onFocus={() => setTierTabStopIndex(index)}
                  >
                    {(() => {
                      const percent = contextWindowBudgetTierPercent(option.tokens, tierBase);
                      const absolute = formatTokenCount(option.tokens);
                      return (
                        <span className="tabular-nums">
                          {percent === null ? absolute : `${t('ccAgent.contextWindowBudget.optionPercent', { percent })} · ${absolute}`}
                        </span>
                      );
                    })()}
                    {option.kind === 'default' && (
                      <span className="ml-1.5 text-12 font-normal text-[var(--text-secondary)]">
                        {t('ccAgent.contextWindowBudget.optionDefault')}
                      </span>
                    )}
                    {price && (
                      <span className="ml-auto pl-3 text-12 font-normal tabular-nums text-[var(--text-secondary)]">
                        {t('ccAgent.contextWindowBudget.inputPrice', { price })}
                      </span>
                    )}
                  </TierRow>
                );
              })}
            </div>
            {shrinkWarning && (
              <p className="mx-2 mt-1.5 border-t border-[var(--border-default)] pt-1.5 text-11 leading-[1.5] text-[var(--warning-fg)]">
                {t('ccAgent.contextWindowBudget.shrinkWarning', {
                  used: formatTokenCount(contextTokens),
                })}
              </p>
            )}
            {!disabled && limitProviderId && (
              <div className="mt-3 border-t border-[var(--border-default)] pt-3">
                {remoteModel && !sharedProviderId ? (
                  <p className="text-12 leading-relaxed text-[var(--text-secondary)]">
                    {t('ccAgent.contextRingPanel.remoteModelSettings')}
                  </p>
                ) : (
                  <>
                    <button
                      type="button"
                      onClick={() => {
                        const params = sharedProviderId
                          ? new URLSearchParams({
                              tab: 'providers',
                              [PROVIDER_SHARE_RECEIVED_PARAM]: sharedProviderId,
                            })
                          : new URLSearchParams({
                              tab: 'providers',
                              connect: limitProviderId,
                              model,
                              agent: makerAgent,
                            });
                        closeCard();
                        navigate(`/settings?${params.toString()}`);
                      }}
                      className="inline-flex min-h-6 items-center gap-1 rounded-full text-12 font-medium text-[var(--text-secondary)] outline-none hover:text-[var(--text-primary)] focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
                    >
                      {t('ccAgent.contextRingPanel.modelSettings')}
                      <span aria-hidden="true">↗</span>
                    </button>
                    <p className="mt-1 text-12 leading-relaxed text-[var(--text-secondary)]">
                      {t('ccAgent.contextRingPanel.modelSettingsHint')}
                    </p>
                  </>
                )}
              </div>
            )}
          </details>
        )}
      </PopoverContent>
    </Popover>
  );
}

function TierRow({
  tokens,
  checked,
  disabled,
  onSelect,
  tabIndex,
  buttonRef,
  onFocus,
  children,
}: {
  tokens: number;
  checked: boolean;
  disabled: boolean;
  onSelect: () => void;
  tabIndex: number;
  buttonRef: (node: HTMLButtonElement | null) => void;
  onFocus: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={checked}
      disabled={disabled}
      data-token={tokens}
      ref={buttonRef}
      tabIndex={tabIndex}
      onFocus={onFocus}
      onClick={onSelect}
      className={cn(
        'relative flex w-full cursor-default select-none items-center rounded-lg py-1.5 pl-8 pr-2 text-left text-13 font-medium',
        'outline-none transition-colors hover:bg-sidebar-item-hover',
        'focus-visible:bg-sidebar-item-hover focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
        'disabled:pointer-events-none disabled:opacity-50',
      )}
    >
      <span className="absolute left-2 flex h-3.5 w-3.5 items-center justify-center">
        {checked && (
          <svg width="15" height="15" viewBox="0 0 15 15" fill="none" xmlns="http://www.w3.org/2000/svg">
            <path
              d="M7.49991 0.876953C3.84222 0.876953 0.877075 3.8421 0.877075 7.49979C0.877075 11.1575 3.84222 14.123 7.49991 14.123C11.1576 14.123 14.1227 11.1575 14.1227 7.49979C14.1227 3.8421 11.1576 0.876953 7.49991 0.876953ZM7.49991 1.82695C10.6329 1.82695 13.1727 4.3668 13.1727 7.49979C13.1727 10.6328 10.6329 13.173 7.49991 13.173C4.36692 13.173 1.82708 10.6328 1.82708 7.49979C1.82708 4.3668 4.36692 1.82695 7.49991 1.82695ZM7.49991 4.37695C5.77492 4.37695 4.37708 5.77479 4.37708 7.49979C4.37708 9.22479 5.77492 10.623 7.49991 10.623C9.22491 10.623 10.6227 9.22479 10.6227 7.49979C10.6227 5.77479 9.22491 4.37695 7.49991 4.37695Z"
              fill="currentColor"
              fillRule="evenodd"
              clipRule="evenodd"
            />
          </svg>
        )}
      </span>
      {children}
    </button>
  );
}

function formatTokenCount(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  const trim = (text: string): string =>
    text.includes('.') ? text.replace(/0+$/, '').replace(/\.$/, '') : text;
  if (n >= 1_000_000) return `${trim((n / 1_000_000).toFixed(2))}M`;
  if (n >= 1_000) {
    if (n / 1_000 >= 999.95) return `${trim((n / 1_000_000).toFixed(2))}M`;
    return `${trim((n / 1_000).toFixed(1))}K`;
  }
  return String(Math.round(n));
}

const BOUNDS_TTL_MS = 60_000;

export function isBoundsCacheEntryStale(
  entry: { fetchedAt: number } | undefined | null,
  now: number,
): boolean {
  if (!entry) return true;
  return !(now - entry.fetchedAt < BOUNDS_TTL_MS);
}

interface CachedBounds {
  taskKey: string;
  value: SessionContextWindowBounds | null;
  fetchedAt: number;
}

const boundsCache = new Map<string, CachedBounds>();

export function __clearAllBoundsCachesForTest(): void {
  boundsCache.clear();
}

export function __expireAllBoundsCachesForTest(): void {
  for (const entry of boundsCache.values()) entry.fetchedAt -= BOUNDS_TTL_MS + 1;
}

export function resetRemoteContextWindowBoundsCache(): void {
  boundsCache.clear();
}

const boundsReloadListeners = new Set<{ id: number; taskKey: string; fire: () => void }>();
let boundsReloadListenerSeq = 0;
function notifyBoundsReload(exceptId: number, taskKey: string): void {
  for (const [key, entry] of boundsCache) {
    if (entry.taskKey === taskKey) boundsCache.delete(key);
  }
  for (const listener of boundsReloadListeners) {
    if (listener.id !== exceptId && listener.taskKey === taskKey) listener.fire();
  }
}

async function queryAuthoritativeBounds(
  deviceId: string | undefined,
  sessionId: string,
  route: { agent: MakerAgentKindWire; providerId: string | null; model: string } | undefined,
  agentDeviceId?: string,
): Promise<SessionContextWindowBounds | null> {
  if (deviceId) {
    const raw = await window.electronAPI.deviceLink.invoke(
      deviceId, 'maker:get-context-window-bounds', [sessionId, route],
    );
    return normalizeSessionContextWindowBounds(raw, { allowBudgetOnly: Boolean(agentDeviceId) });
  }
  const raw = await window.electronAPI.maker.getSessionContextWindowBounds(sessionId, route);
  const hasLocalBudget = raw?.defaultWindow === null && raw.maxWindow === null
    && (raw.budget === null
      ? raw.budgetCustomized === false
      : raw.budgetCustomized === true && normalizeContextWindowBudget(raw.budget) === raw.budget);
  return normalizeSessionContextWindowBounds(raw, { allowBudgetOnly: Boolean(agentDeviceId) || hasLocalBudget });
}

export function useSessionContextWindowBounds(
  deviceId: string | undefined,
  sessionId: string,
  model: string,
  agentKind: MakerAgentKindWire,
  providerId?: string | null,
  agentDeviceId?: string,
  useSavedTaskRoute = false,
): {
  bounds: SessionContextWindowBounds | null;
  routeKey: string;
  boundsFetchedAt: number;
  refresh: () => void;
  refreshIfStale: () => void;
} {
  const taskKey = JSON.stringify([deviceId, sessionId]);
  const key = JSON.stringify([deviceId, sessionId, agentKind, providerId, model, agentDeviceId, useSavedTaskRoute]);
  const [boundsState, setBoundsState] = useState<{
    key: string;
    value: SessionContextWindowBounds | null;
    fetchedAt: number;
  }>(() => {
    const cached = boundsCache.get(key);
    return { key, value: cached?.value ?? null, fetchedAt: cached?.fetchedAt ?? 0 };
  });
  const bounds = boundsState.key === key
    ? boundsState.value
    : (boundsCache.get(key)?.value ?? null);
  const boundsFetchedAt = boundsState.key === key
    ? boundsState.fetchedAt
    : (boundsCache.get(key)?.fetchedAt ?? 0);
  const activeKeyRef = useRef(key);
  const [reloadToken, setReloadToken] = useState(0);
  const instanceIdRef = useRef(++boundsReloadListenerSeq);
  useEffect(() => {
    const listener = {
      id: instanceIdRef.current,
      taskKey,
      fire: () => setReloadToken((token) => token + 1),
    };
    boundsReloadListeners.add(listener);
    return () => {
      boundsReloadListeners.delete(listener);
    };
  }, [taskKey]);

  useEffect(() => {
    if (deviceId || !key) return;
    const unsubscribe = window.electronAPI?.maker?.onProvidersChanged?.(() => {
      boundsCache.delete(key);
      setReloadToken((token) => token + 1);
    });
    return () => unsubscribe?.();
  }, [deviceId, key]);

  useEffect(() => {
    activeKeyRef.current = key;
    if (!model || !sessionId || isSharedTaskPeer(deviceId)) {
      setBoundsState({ key, value: null, fetchedAt: 0 });
      return;
    }
    const cached = boundsCache.get(key);
    if (cached && reloadToken === 0 && Date.now() - cached.fetchedAt < BOUNDS_TTL_MS) {
      setBoundsState({ key, value: cached.value, fetchedAt: cached.fetchedAt });
      return;
    }
    let cancelled = false;
    void (async () => {
      const route = useSavedTaskRoute ? undefined : { agent: agentKind, providerId: providerId ?? null, model };
      try {
        const view = await queryAuthoritativeBounds(deviceId, sessionId, route, agentDeviceId);
        if (cancelled) return;
        const resolved = view;
        const fetchedAt = Date.now();
        boundsCache.set(key, { taskKey, value: resolved, fetchedAt });
        if (!cancelled && activeKeyRef.current === key) setBoundsState({ key, value: resolved, fetchedAt });
      } catch {
        if (cancelled) return;
        if (!cancelled && activeKeyRef.current === key) setBoundsState({ key, value: null, fetchedAt: 0 });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [deviceId, agentDeviceId, key, taskKey, sessionId, model, agentKind, providerId, useSavedTaskRoute, reloadToken]);

  const refresh = useCallback(() => {
    notifyBoundsReload(instanceIdRef.current, taskKey);
    setReloadToken((token) => token + 1);
  }, [taskKey]);
  const refreshIfStale = useCallback(() => {
    if (!useSavedTaskRoute && !isBoundsCacheEntryStale(boundsCache.get(key), Date.now())) return;
    setReloadToken((token) => token + 1);
  }, [key, useSavedTaskRoute]);
  return { bounds, routeKey: key, boundsFetchedAt, refresh, refreshIfStale };
}
