import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import {
  formatThinkingShare,
  traceHasPlot,
  traceRateMarks,
  traceThinkingTokens,
  type GenerationTrace,
} from '@cindy/maker-shared/usage-format';
import { formatCompactTokens } from '@/lib/usageFormat';
import { GenerationTraceChart } from './GenerationTraceChart';

export function TurnGenerationTrace({ trace }: { trace: GenerationTrace }) {
  const { t } = useTranslation();
  const marks = useMemo(() => traceRateMarks(trace), [trace]);
  const toMs = Math.max(trace.durationMs, marks.at(-1)?.durationMs ?? 0, trace.speed.at(-1)?.[0] ?? 0);
  const thinking = traceThinkingTokens(trace);
  const share = thinking === null ? null : formatThinkingShare(thinking, trace.reportedOutputTokens);
  const amount = thinking === null ? null : share === null
    ? t('usageDetails.traceThinkingTokens', { thinking: formatCompactTokens(thinking) })
    : t('usageDetails.traceThinkingShare', { share });
  const showPlot = traceHasPlot(trace);
  return (
    <div className="space-y-1.5" data-testid="turn-generation-trace">
      {showPlot && (
        <GenerationTraceChart
          points={trace.speed.map(([at, rate]) => ({ at, rate, settled: trace.requestRateTimes?.includes(at) }))}
          marks={marks}
          fromMs={0}
          toMs={toMs}
          width={288}
          speedHeight={48}
          strokeHeight={22}
          label={t('usageDetails.traceChartLabel')}
          className="w-full"
        />
      )}
      <div className="flex flex-wrap justify-between gap-x-3 text-12 tabular-nums text-[var(--text-secondary)]">
        {amount !== null && <span className="whitespace-nowrap" data-testid="turn-thinking-share">{amount}</span>}
        <span className="whitespace-nowrap">{t('usageDetails.traceRequests', { requests: trace.requests })}</span>
      </div>
    </div>
  );
}
