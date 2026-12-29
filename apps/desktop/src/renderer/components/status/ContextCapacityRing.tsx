import { useMemo, useState, type ComponentProps } from 'react';
import { useTranslation } from 'react-i18next';
import { Tip } from '@/components/ui/tooltip';
import { useCodexContextWindow } from '@/hooks/useCodexContextWindow';
import { getModelsForVendor } from '@/lib/modelDefinitions';
import {
  computeContextRingMetrics,
  resolveDisplayContextWindow,
  resolvePluginCompactionThreshold,
  type ObservedCompactionReading,
} from '@/lib/contextWindow';
import { CODEX_MAX_COMPACTION_PCT, codexAutoCompactCeiling } from '../../../shared/modelContextLimit';
import { resolveRouteContextWindowBounds } from '../../../shared/sessionContextWindow';
import { ContextRingPopover } from './ContextRingPopover';
import { ContextWindowBudgetChip } from './ContextWindowBudgetChip';
import { ContextBreakdownSection } from './ContextBreakdownSection';
import appI18n, { type TFunction } from 'i18next';

export function formatTokenCount(n: number): string {
  if (n >= 1_000_000) {
    const m = n / 1_000_000;
    return `${Number.isInteger(m) ? m : m.toFixed(1)}M`;
  }
  if (n >= 1_000) {
    const k = n / 1_000;
    return `${Number.isInteger(k) ? k : k.toFixed(1)}K`;
  }
  return n.toString();
}

export function getModelContextWindow(
  model: string,
  vendorKey: 'cc' | 'codex' | 'pi',
  deviceId?: string,
): number | undefined {
  const found = getModelsForVendor(vendorKey, deviceId).find((m) => m.id === model);
  return found?.contextWindow;
}

interface ContextCapacityRingProps {
  isRunning?: boolean;
  visible?: boolean;
  sessionId?: string;
  providerId?: string | null;
  contextTokens: number;
  model: string;
  vendorKey: 'cc' | 'codex' | 'pi';
  sdkContextWindow: number;
  reportedOnly?: boolean;
  autoCompactThreshold?: number | null;
  observedAutoCompactThreshold?: ObservedCompactionReading | null;
  verifiedContextWindow?: number | null;
  deviceId?: string;
  agentDeviceId?: string;
  remoteHostId?: string | null;
  onCompact?: () => void;
  providers?: ComponentProps<typeof ContextWindowBudgetChip>['providers'];
  disabled?: boolean;
}

export function ContextCapacityRing(props: ContextCapacityRingProps) {
  const {
    isRunning, visible = true, sessionId, providerId, contextTokens, model, vendorKey, sdkContextWindow,
    reportedOnly = false, verifiedContextWindow, deviceId, agentDeviceId, onCompact, providers, disabled,
  } = props;
  const { t } = useTranslation();
  const [contextInspection, setContextInspection] = useState(0);
  const codexContext = useCodexContextWindow({
    enabled: visible && !reportedOnly && vendorKey === 'codex' && Boolean(sessionId),
    providerId,
    modelId: model,
    sessionId,
    deviceId,
    reportedWindow: sdkContextWindow,
    refreshKey: `${agentDeviceId ?? ''}:${isRunning}:${contextInspection}`,
  });
  const executionModelWindow = useMemo(() => {
    if (!agentDeviceId || !providers || reportedOnly || vendorKey === 'codex') return undefined;
    return resolveRouteContextWindowBounds(
      providers, vendorKey === 'cc' ? 'claude-code' : vendorKey, providerId, model, 'remote',
    )?.defaultWindow;
  }, [agentDeviceId, providers, reportedOnly, vendorKey, providerId, model]);
  const renderContent = (sharedWindow: number | null) => {
    const contextWindow = reportedOnly ? sdkContextWindow : resolveDisplayContextWindow({
      sdkContextWindow,
      verifiedContextWindow: agentDeviceId ? undefined : verifiedContextWindow,
      runtimeWindowAuthoritative: vendorKey === 'codex',
      nativeContextWindow: codexContext?.contextWindow,
      nativeContextPending: codexContext?.pendingApply,
      modelContextWindow: agentDeviceId
        ? sharedWindow ?? executionModelWindow
        : getModelContextWindow(model, vendorKey, deviceId),
    });
    return renderCapacityContent(props, contextWindow, codexContext, contextInspection, t);
  };

  if (sessionId && !reportedOnly) {
    return (
      <ContextWindowBudgetChip
        sessionId={sessionId}
        contextTokens={contextTokens}
        model={model}
        providerId={providerId}
        agentKind={vendorKey}
        providers={providers}
        deviceId={deviceId}
        agentDeviceId={agentDeviceId}
        disabled={disabled}
        onInspect={() => setContextInspection((n) => n + 1)}
        onCompact={onCompact}
      >
        {renderContent}
      </ContextWindowBudgetChip>
    );
  }

  if (sessionId && reportedOnly) {
    const { ringContent, details, hasUsage, pct } = renderContent(null);
    return (
      <ContextRingPopover
        details={details}
        onCompact={onCompact}
        triggerDataAttribute="capacity-ring"
        ariaLabel={
          hasUsage
            ? t('ccAgent.contextRingPanel.pluginTriggerLabel', { pct })
            : t('ccAgent.contextRingPanel.pluginTriggerUnknownLabel')
        }
      >
        {ringContent}
      </ContextRingPopover>
    );
  }

  const { ringContent, tooltipText } = renderContent(null);
  return (
    <Tip text={tooltipText}>
      {onCompact ? (
        <button
          type="button"
          onClick={onCompact}
          aria-label={t('ccAgent.layout.contextRing.compactHint')}
          className="flex shrink-0 cursor-pointer items-center gap-1 transition-opacity hover:opacity-75 active:opacity-60"
        >
          {ringContent}
        </button>
      ) : (
        <div
          className="flex shrink-0 items-center gap-1"
          onMouseEnter={() => {
            if (!reportedOnly && vendorKey === 'codex') setContextInspection((n) => n + 1);
          }}
        >
          {ringContent}
        </div>
      )}
    </Tip>
  );
}

function renderCapacityContent(
  {
    contextTokens,
    reportedOnly = false,
    autoCompactThreshold,
    observedAutoCompactThreshold,
    model,
    vendorKey,
    sessionId,
    deviceId,
    remoteHostId,
  }: ContextCapacityRingProps,
  contextWindow: number,
  codexContext: ReturnType<typeof useCodexContextWindow>,
  contextInspection: number,
  t: TFunction,
) {
  const hasUsage = contextWindow > 0 && Number.isFinite(contextTokens)
    && (contextTokens > 0 || (reportedOnly && contextTokens === 0));
  const usedTokens = Math.max(0, Number.isFinite(contextTokens) ? contextTokens : 0);
  const compactionThreshold = resolvePluginCompactionThreshold({
    reportedOnly,
    model,
    contextWindow,
    contextTokens: usedTokens,
    reportedThreshold: autoCompactThreshold,
    observedThreshold: observedAutoCompactThreshold,
  });
  const { pct, warningPct, fillColor, statusKey } = computeContextRingMetrics({
    hasUsage,
    usedTokens,
    contextWindow,
    compactionThreshold,
  });

  const size = 20;
  const strokeWidth = 2.5;
  const center = size / 2;
  const radius = (size - strokeWidth) / 2;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = circumference - (circumference * pct) / 100;
  const thresholdColor = warningPct > 90 ? 'var(--error-flat)' : 'var(--warning-fg)';
  const thresholdTick = hasUsage && compactionThreshold
    ? (() => {
        const angleRad = ((compactionThreshold.percentOfWindow / 100) * 360 - 90) * (Math.PI / 180);
        const innerRadius = radius - strokeWidth * 0.7;
        const outerRadius = radius + strokeWidth * 0.45;
        return {
          x1: center + innerRadius * Math.cos(angleRad),
          y1: center + innerRadius * Math.sin(angleRad),
          x2: center + outerRadius * Math.cos(angleRad),
          y2: center + outerRadius * Math.sin(angleRad),
        };
      })()
    : null;

  const thresholdDisplayTokens = compactionThreshold
    ? formatTokenCount(compactionThreshold.tokens)
    : null;
  const tooltipText = !hasUsage
    ? t('ccAgent.contextRingPanel.unknown')
    : compactionThreshold && thresholdDisplayTokens
      ? t('ccAgent.contextRingPanel.tooltipWithThreshold', {
          used: formatTokenCount(usedTokens),
          total: formatTokenCount(contextWindow),
          pct,
          threshold: thresholdDisplayTokens,
          thresholdPct: compactionThreshold.percentOfWindow,
        })
      : t('ccAgent.contextRingPanel.tooltipBasic', {
          used: formatTokenCount(usedTokens),
          total: formatTokenCount(contextWindow),
          pct,
        });

  const ringContent = (
    <>
      <svg
        width={size}
        height={size}
        viewBox={`0 0 ${size} ${size}`}
        className="shrink-0"
        aria-hidden="true"
        focusable="false"
      >
        <circle
          cx={center}
          cy={center}
          r={radius}
          fill="none"
          stroke="var(--msg-tool-card-border)"
          strokeWidth={strokeWidth}
        />
        <circle
          cx={center}
          cy={center}
          r={radius}
          fill="none"
          stroke={fillColor}
          strokeWidth={strokeWidth}
          strokeDasharray={circumference}
          strokeDashoffset={dashOffset}
          strokeLinecap="round"
          transform={`rotate(-90 ${center} ${center})`}
        />
        {thresholdTick && compactionThreshold && (
          <line
            data-compaction-threshold-tick={compactionThreshold.percentOfWindow}
            x1={thresholdTick.x1}
            y1={thresholdTick.y1}
            x2={thresholdTick.x2}
            y2={thresholdTick.y2}
            stroke={thresholdColor}
            strokeWidth={1.5}
            strokeLinecap="round"
          />
        )}
      </svg>
      <span className="text-12 font-medium leading-none" style={{ color: fillColor }}>
        {hasUsage ? `${pct}%` : '—'}
      </span>
    </>
  );

  const details = (
    <div className="space-y-4">
      <div>
        <p className="text-11 font-medium tracking-widest text-[var(--text-tertiary)]">CONTEXT</p>
        <h3 className="mt-1 text-16 font-medium text-[var(--text-primary)]">
          {t('ccAgent.contextRingPanel.title')}
        </h3>
        <p className="mt-1.5 text-12 leading-relaxed text-[var(--text-secondary)]">
          {t('ccAgent.contextRingPanel.meaning')}
        </p>
      </div>
      <div>
        <div className="flex items-end justify-between gap-3">
          <div className="flex items-baseline gap-1 tabular-nums text-[var(--text-primary)]">
            <span className="text-28 font-medium leading-none tracking-tight">
              {hasUsage ? pct : '—'}
            </span>
            {hasUsage && <span className="text-16">%</span>}
            <span className="ml-1 text-12 text-[var(--text-secondary)]">
              {t('ccAgent.contextRingPanel.used')}
            </span>
          </div>
          <span className="text-12 font-medium" style={{ color: fillColor }}>
            {t(`ccAgent.contextRingPanel.${statusKey}`)}
          </span>
        </div>
        {hasUsage && (
          <>
            <div className="relative mt-3">
              <div
                role="progressbar"
                aria-label={t('ccAgent.contextRingPanel.used')}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={pct}
                className="h-1.5 overflow-hidden rounded-full bg-[var(--msg-tool-card-border)]"
              >
                <div
                  className="h-full rounded-full"
                  style={{ width: `${pct}%`, backgroundColor: fillColor }}
                />
              </div>
              {compactionThreshold && (
                <span
                  aria-hidden="true"
                  data-compaction-threshold-marker={compactionThreshold.percentOfWindow}
                  className="pointer-events-none absolute top-1/2 h-3 w-0.5 -translate-x-1/2 -translate-y-1/2 rounded-full"
                  style={{
                    left: `${compactionThreshold.percentOfWindow}%`,
                    backgroundColor: thresholdColor,
                  }}
                />
              )}
            </div>
            <p className="mt-2 text-11 tabular-nums text-[var(--text-secondary)]">
              {t('ccAgent.contextRingPanel.tokens', {
                used: usedTokens.toLocaleString(appI18n.language),
                total: contextWindow.toLocaleString(appI18n.language),
                remaining: Math.max(0, contextWindow - usedTokens).toLocaleString(appI18n.language),
              })}
            </p>
          </>
        )}
        {(!hasUsage || warningPct <= 70) && (
          <p className="mt-2 text-12 leading-relaxed text-[var(--text-secondary)]">
            {t(`ccAgent.contextRingPanel.${!hasUsage ? 'unknownHint' : 'continueHint'}`)}
          </p>
        )}
      </div>
      {reportedOnly && (
        <div
          className="border-t border-[var(--border-default)] pt-3"
          data-testid="plugin-compaction-section"
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              <p className="text-12 font-medium text-[var(--text-primary)]">
                {t('ccAgent.contextRingPanel.auto')}
              </p>
              {compactionThreshold?.source === 'observed' && (
                <span className="rounded-full bg-[var(--surface-chip)] px-1.5 py-0.5 text-10 font-medium text-[var(--text-tertiary)]">
                  {t('ccAgent.contextRingPanel.compactionObservedBadge')}
                </span>
              )}
            </div>
            {compactionThreshold && thresholdDisplayTokens && (
              <span
                className="text-11 font-medium tabular-nums"
                style={{ color: warningPct > 70 ? thresholdColor : 'var(--text-secondary)' }}
              >
                {t(
                  compactionThreshold.source === 'reported'
                    ? 'ccAgent.contextRingPanel.pluginAutoThresholdExact'
                    : 'ccAgent.contextRingPanel.pluginAutoThresholdApprox',
                  {
                    threshold: thresholdDisplayTokens,
                    percent: compactionThreshold.percentOfWindow,
                  },
                )}
              </span>
            )}
          </div>
          <p className="mt-1 text-12 leading-relaxed text-[var(--text-secondary)]">
            {compactionThreshold && thresholdDisplayTokens
              ? compactionThreshold.source === 'observed'
                ? t('ccAgent.contextRingPanel.pluginAutoObservedHelp', {
                    threshold: thresholdDisplayTokens,
                    percent: compactionThreshold.percentOfWindow,
                  })
                : t('ccAgent.contextRingPanel.pluginAutoReportedHelp', {
                    threshold: thresholdDisplayTokens,
                    percent: compactionThreshold.percentOfWindow,
                  })
              : t('ccAgent.contextRingPanel.pluginAutoUnknownHelp')}
          </p>
        </div>
      )}
      {!reportedOnly && vendorKey === 'codex' && (
        <div className="border-t border-[var(--border-default)] pt-3">
          <p className="text-12 font-medium text-[var(--text-primary)]">
            {t('ccAgent.contextRingPanel.auto')}
          </p>
          <p className="mt-1 text-12 leading-relaxed text-[var(--text-secondary)]">
            {t('ccAgent.contextRingPanel.autoHelp')}
          </p>
          {codexContext?.pendingApply && (
            <p className="mt-1 text-12 text-[var(--warning-fg)]">
              {t('ccAgent.layout.contextRing.codexPendingHint')}
            </p>
          )}
          <details className="mt-2 text-11 text-[var(--text-secondary)]">
            <summary className="cursor-pointer">{t('ccAgent.contextRingPanel.technical')}</summary>
            <p className="mt-1 leading-relaxed">
              {codexContext
                ? t('settings.providers.models.advanced.codexContextValues', {
                    total: codexContext.contextWindow.toLocaleString(appI18n.language),
                    usable: codexContext.usableContextWindow.toLocaleString(appI18n.language),
                    compact: codexContext.autoCompactTokenLimit.toLocaleString(appI18n.language),
                  })
                : t('settings.providers.models.advanced.codexContextUnknown')}
            </p>
            {codexContext && codexContext.autoCompactTokenLimit === codexAutoCompactCeiling(codexContext.contextWindow) && (
              <p className="mt-1 leading-relaxed">
                {t('settings.providers.models.advanced.compaction.codexCeiling', { max: CODEX_MAX_COMPACTION_PCT })}
              </p>
            )}
          </details>
        </div>
      )}
      {sessionId && !reportedOnly && !deviceId && !remoteHostId && (
        <ContextBreakdownSection
          sessionId={sessionId}
          deviceId={deviceId}
          remoteHostId={remoteHostId}
          contextTokens={usedTokens}
          contextWindow={contextWindow}
          inspectTrigger={contextInspection}
        />
      )}
    </div>
  );
  return { ringContent, details, tooltipText, hasUsage, pct };
}
