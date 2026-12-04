/**
 * 模型榜：Arena 智能体榜的三个分榜，标出本机能不能真的调起来。
 *
 * 数据两条来源：随包目录里的 Arena 榜（`@cindy/model-providers` 的 arena-frontier），
 * 以及当前已连接的供应商目录（`maker.listProviders`）。不发请求、不缓存。
 */
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Badge } from '@/components/ui/badge';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { SettingsCard, SettingsSection } from '@/components/ui/settings-rows';
import { Spinner } from '@/components/ui/spinner';
import { Switch } from '@/components/ui/switch';
import { useProviders } from '@/hooks/useProviders';
import { ArenaFrontierChart } from './ArenaFrontierChart';
import { catalogEntriesFromProviders } from './catalogEntries';
import { Button } from '@/components/ui/button';
import {
  buildLeaderboard,
  planTask,
  type RouteDecision,
  type RouteTuple,
  type ProviderDirectoryEntry,
  type ArenaBoard,
  type CatalogRouteEntry,
  type Leaderboard,
} from '@cindy/model-providers';

const BOARDS: ArenaBoard[] = ['code', 'work', 'chat'];

/** `arena:code:2026-11-22:High` 里的档位；与本机档位不同才算"借用"。 */
function borrowedTier(decision: RouteDecision): string | null {
  const source = decision.scoreSource;
  const effort = decision.route?.effort;
  if (!source || !effort) return null;
  // 来源形如 `arena:code:2026-11-22:High`（四段）；没有档位后缀时是 `arena:code:2026-11-22`。
  const parts = source.split(':');
  const tier = parts.length >= 4 ? parts[parts.length - 1] : null;
  if (!tier) return null;
  const norm = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, '');
  return norm(tier) === norm(effort) ? null : tier;
}

export function ModelArenaPanel() {
  const { t } = useTranslation();
  const [board, setBoard] = useState<ArenaBoard>('code');
  const [onlyAvailable, setOnlyAvailable] = useState(true);
  const [selected, setSelected] = useState<string | null>(null);
  const [order, setOrder] = useState('修一个 Python 函数的空列表崩溃');
  // 任务类型由用户选，不从原话猜：猜错会换榜、换能力要求、换验收成本。
  const [taskType, setTaskType] = useState<'code' | 'document' | 'qa'>('code');
  const [budgetInput, setBudgetInput] = useState('10');
  const [decision, setDecision] = useState<RouteDecision | null>(null);
  const [trialError, setTrialError] = useState<string | null>(null);

  // 用共享的供应商快照，而不是挂载时读一次：同一页里连上/断开供应商后，
  // 榜单和下一次试算要跟着变，不能等面板收起重开。
  const { providers: providerViews, loading, error } = useProviders();
  const entries = useMemo<CatalogRouteEntry[] | null>(
    () => (loading ? null : catalogEntriesFromProviders(providerViews)),
    [loading, providerViews],
  );
  const providers = useMemo<ProviderDirectoryEntry[]>(
    () => providerViews as unknown as ProviderDirectoryEntry[],
    [providerViews],
  );
  const failed = error !== null;

  // 前台路线必须取自目录里真实存在的档位：DeepSeek V4.1 Flash 只提供 low/high/max，
  // 写死 medium 会让前台被判成“不可用”，把结果误导成“前台缺能力”。
  // 前台取本机真实存在的路线：预设里同一个模型可能有别名 ID（deepseek-v4-flash /
  // deepseek-v4.1-flash），写死一个 ID 会在别名环境下让前台被判成"不可用"。
  const frontDesk = useMemo<RouteTuple>(() => {
    const list = entries ?? [];
    const piOpenCode = list.filter((item) => item.engine === 'pi' && item.provider === 'opencode-go');
    const entry = piOpenCode.find((item) => /deepseek-v4(\.1)?-flash/.test(item.model))
      ?? piOpenCode[0]
      ?? list[0];
    const effort = entry?.efforts.includes('max')
      ? 'max'
      : entry?.efforts.includes('high') ? 'high' : (entry?.efforts[0] ?? 'high');
    return [entry?.engine ?? 'pi', entry?.provider ?? 'opencode-go', entry?.model ?? 'deepseek-v4.1-flash', effort] as RouteTuple;
  }, [entries]);

  const leaderboard: Leaderboard | null = useMemo(
    () => (entries ? buildLeaderboard(entries, board, { onlyAvailable }) : null),
    [entries, board, onlyAvailable],
  );

  const boardOptions = BOARDS.map((value) => ({ value, label: t(`modelArena.board.${value}`) }));

  return (
    <SettingsSection
      title={t('modelArena.title')}
      description={t('modelArena.description')}
    >
      <SettingsCard>
        <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
          <SegmentedControl
            density="sm"
            value={board}
            onValueChange={(value) => setBoard(value as ArenaBoard)}
            options={boardOptions}
            aria-label={t('modelArena.boardLabel')}
          />
          <label className="flex items-center gap-2 text-sm text-text-secondary">
            <Switch checked={onlyAvailable} onCheckedChange={setOnlyAvailable} aria-label={t('modelArena.onlyAvailable')} />
            {t('modelArena.onlyAvailable')}
          </label>
        </div>

        <div className="border-b border-border-subtle px-4 py-3">
          <div className="flex flex-wrap items-end gap-2">
            <label className="text-11 text-text-tertiary">
              {t('modelArena.trialTaskType')}
              <SegmentedControl
                density="sm"
                value={taskType}
                onValueChange={(value) => setTaskType(value as 'code' | 'document' | 'qa')}
                options={[
                  { value: 'code', label: t('modelArena.taskType.code') },
                  { value: 'document', label: t('modelArena.taskType.document') },
                  { value: 'qa', label: t('modelArena.taskType.qa') },
                ]}
                aria-label={t('modelArena.trialTaskType')}
              />
            </label>
            <label className="min-w-[220px] flex-1 text-11 text-text-tertiary">
              {t('modelArena.trialRequest')}
              <input
                value={order}
                onChange={(event) => setOrder(event.target.value)}
                className="mt-1 w-full rounded-lg border border-[var(--border-default)] bg-transparent px-2 py-1 text-12 text-text-primary outline-none focus:border-[var(--accent-cta-bg)]"
                placeholder={t('modelArena.trialPlaceholder')}
              />
            </label>
            <label className="w-[110px] text-11 text-text-tertiary">
              {t('modelArena.trialBudget')}
              <input
                type="number"
                min={1}
                step={1}
                value={budgetInput}
                onChange={(event) => setBudgetInput(event.target.value)}
                className="mt-1 w-full rounded-lg border border-[var(--border-default)] bg-transparent px-2 py-1 text-12 tabular-nums text-text-primary outline-none focus:border-[var(--accent-cta-bg)]"
              />
            </label>
            <Button
              size="sm"
              data-settings-search-skip=""
              disabled={!order.trim() || !Number.isSafeInteger(Number(budgetInput)) || Number(budgetInput) < 1}
              onClick={() => {
                const budgetCents = Number(budgetInput);
                setTrialError(null);
                try {
                  setDecision(planTask({
                    request: order.trim(),
                    taskType,
                    acceptance: t('modelArena.trialAcceptance'),
                    budgetCents,
                    frontDesk,
                    providers,
                  }));
                } catch (cause) {
                  // 输入不合格时策略会同步抛错：把原因说清楚，别把上一次结果留在页面上。
                  setDecision(null);
                  setTrialError(cause instanceof Error ? cause.message : String(cause));
                }
              }}
            >
              {t('modelArena.trialRun')}
            </Button>
          </div>

          {(trialError || (!order.trim() && decision === null)) && (
            <p className="mt-2 text-11 text-text-tertiary">
              {trialError ? t('modelArena.trialInvalid', { detail: trialError }) : t('modelArena.trialInvalid', { detail: '—' })}
            </p>
          )}

          {decision && (
            <div className="mt-2 rounded-xl border border-[var(--border-default)] p-2.5 text-11">
              <div className="flex flex-wrap items-center gap-2 text-12 text-text-primary">
                <span className="font-medium">{t(`modelArena.action.${decision.action}`)}</span>
                {decision.route && (
                  <span className="text-text-secondary">
                    {decision.route.engine} · {decision.route.provider} · {decision.route.model}
                    {decision.route.effort ? ` · ${decision.route.effort}` : ''}
                  </span>
                )}
                {decision.score != null && (
                  <span className="tabular-nums text-text-tertiary">
                    {decision.score}
                    {/* 借用别的档位成绩时要写出来源，别让这个数字看起来是本档实测的。 */}
                    {borrowedTier(decision) && (
                      <span className="ml-1 text-10">
                        {t('modelArena.scoreFromTier', { tier: borrowedTier(decision) })}
                      </span>
                    )}
                  </span>
                )}
              </div>
              <div className="mt-1 text-text-secondary">
                {t(`modelArena.reason.${decision.selectionReason ?? decision.reason ?? 'unknown'}`, {
                  defaultValue: decision.selectionReason ?? decision.reason ?? '',
                })}
              </div>
              {decision.economics && (
                <div className="mt-1 tabular-nums text-text-tertiary">
                  {t('modelArena.trialEconomics', {
                    self: decision.economics.frontDeskDeliveredCents ?? '—',
                    routed: decision.economics.chosenDeliveredCents,
                    margin: Math.round(decision.economics.dispatchMargin * 100),
                  })}
                  {decision.costBasis === 'arena-median' && ` · ${t('modelArena.costBasisArena')}`}
                </div>
              )}
            </div>
          )}
        </div>

        {leaderboard && leaderboard.rows.length > 1 && (
          <ArenaFrontierChart rows={leaderboard.rows} selected={selected} onSelect={setSelected} />
        )}

        {failed ? (
          <p className="px-4 py-3 text-sm text-text-secondary">{t('modelArena.unavailable')}</p>
        ) : !leaderboard ? (
          <div className="flex items-center gap-2 px-4 py-3 text-sm text-text-secondary">
            <Spinner size="sm" /> {t('modelArena.loading')}
          </div>
        ) : leaderboard.rows.length === 0 ? (
          <p className="px-4 py-3 text-sm text-text-secondary">{t('modelArena.empty')}</p>
        ) : (
          <ul className="m-0 list-none p-0">
            {leaderboard.rows.map((row, index) => (
              <li
                key={`${row.label}-${row.effort ?? ''}`}
                onClick={() => setSelected(`${row.label}|${row.effort ?? ''}`)}
                className={`flex cursor-pointer items-center gap-3 border-t border-border-subtle px-4 py-2 text-sm ${
                  selected === `${row.label}|${row.effort ?? ''}` ? 'bg-[var(--surface-hover)]' : ''
                }`}
              >
                <span className="w-6 shrink-0 text-right tabular-nums text-text-tertiary">{index + 1}</span>
                <span className="min-w-0 flex-1 truncate text-text-primary">
                  {row.effort ? `${row.label} (${row.effort})` : row.label}
                </span>
                <span className="shrink-0 tabular-nums text-text-secondary">{row.index}</span>
                <span className="w-20 shrink-0 text-right tabular-nums text-text-tertiary">
                  {row.usdPerTask === null ? '—' : `$${row.usdPerTask.toFixed(2)}`}
                </span>
                {row.routes.length > 0 ? (
                  <Badge tone="accent" size="xs" className="shrink-0">
                    {t('modelArena.available', { count: row.routes.length })}
                  </Badge>
                ) : (
                  <Badge tone="outline" size="xs" className="shrink-0">{t('modelArena.notConnected')}</Badge>
                )}
              </li>
            ))}
          </ul>
        )}

        {leaderboard && (
          <p className="border-t border-border-subtle px-4 py-2 text-xs text-text-tertiary">
            {t('modelArena.footer', { asOf: leaderboard.asOf, total: leaderboard.total, available: leaderboard.availableCount })}
          </p>
        )}
      </SettingsCard>
    </SettingsSection>
  );
}
