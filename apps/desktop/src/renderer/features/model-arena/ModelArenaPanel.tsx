/**
 * 模型榜：Arena 智能体榜的三个分榜，标出本机能不能真的调起来。
 *
 * 数据两条来源：随包目录里的 Arena 榜（`@cindy/model-providers` 的 arena-frontier），
 * 以及当前已连接的供应商目录（`maker.listProviders`）。不发请求、不缓存。
 */
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Badge } from '@/components/ui/badge';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { SettingsCard, SettingsSection } from '@/components/ui/settings-rows';
import { Spinner } from '@/components/ui/spinner';
import { Switch } from '@/components/ui/switch';
import { ArenaFrontierChart } from './ArenaFrontierChart';
import { catalogEntriesFromProviders, type ProviderView } from './catalogEntries';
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

export function ModelArenaPanel() {
  const { t } = useTranslation();
  const [board, setBoard] = useState<ArenaBoard>('code');
  const [onlyAvailable, setOnlyAvailable] = useState(true);
  const [entries, setEntries] = useState<CatalogRouteEntry[] | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [providers, setProviders] = useState<ProviderDirectoryEntry[] | null>(null);
  const [order, setOrder] = useState('修一个 Python 函数的空列表崩溃');
  const [budgetCents, setBudgetCents] = useState(10);
  const [decision, setDecision] = useState<RouteDecision | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const snapshot = await window.electronAPI.maker.listProviders();
        if (cancelled) return;
        setEntries(catalogEntriesFromProviders(snapshot.providers as ProviderView[]));
        setProviders(snapshot.providers as unknown as ProviderDirectoryEntry[]);
      } catch {
        if (!cancelled) setFailed(true);
      }
    })();
    return () => { cancelled = true; };
  }, []);

  // 前台路线必须取自目录里真实存在的档位：DeepSeek V4.1 Flash 只提供 low/high/max，
  // 写死 medium 会让前台被判成“不可用”，把结果误导成“前台缺能力”。
  const frontDesk = useMemo<RouteTuple>(() => {
    const entry = entries?.find((item) => item.engine === 'pi'
      && item.provider === 'opencode-go'
      && item.model === 'deepseek-v4.1-flash');
    const efforts = entry?.efforts ?? [];
    const effort = efforts.includes('high') ? 'high' : (efforts[0] ?? 'high');
    return ['pi', 'opencode-go', 'deepseek-v4.1-flash', effort];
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
            <label className="min-w-[220px] flex-1 text-11 text-text-tertiary">
              {t('modelArena.trialRequest')}
              <input
                value={order}
                onChange={(event) => setOrder(event.target.value)}
                className="mt-1 w-full rounded-md border border-[var(--border-default)] bg-transparent px-2 py-1 text-12 text-text-primary outline-none focus:border-[var(--accent-cta-bg)]"
                placeholder={t('modelArena.trialPlaceholder')}
              />
            </label>
            <label className="w-[110px] text-11 text-text-tertiary">
              {t('modelArena.trialBudget')}
              <input
                type="number"
                min={1}
                value={budgetCents}
                onChange={(event) => setBudgetCents(Math.max(1, Number(event.target.value) || 1))}
                className="mt-1 w-full rounded-md border border-[var(--border-default)] bg-transparent px-2 py-1 text-12 tabular-nums text-text-primary outline-none focus:border-[var(--accent-cta-bg)]"
              />
            </label>
            <Button
              size="sm"
              onClick={() => {
                if (!providers) return;
                setDecision(planTask({
                  request: order,
                  taskType: /代码|函数|脚本|测试|报错/.test(order) ? 'code' : /总结|整理|提取|分组/.test(order) ? 'document' : 'qa',
                  acceptance: '通过验收',
                  budgetCents,
                  frontDesk,
                  providers,
                }));
              }}
            >
              {t('modelArena.trialRun')}
            </Button>
          </div>

          {decision && (
            <div className="mt-2 rounded-md border border-[var(--border-default)] p-2.5 text-11">
              <div className="flex flex-wrap items-center gap-2 text-12 text-text-primary">
                <span className="font-medium">{t(`modelArena.action.${decision.action}`)}</span>
                {decision.route && (
                  <span className="text-text-secondary">
                    {decision.route.engine} · {decision.route.provider} · {decision.route.model}
                    {decision.route.effort ? ` · ${decision.route.effort}` : ''}
                  </span>
                )}
                {decision.score != null && (
                  <span className="tabular-nums text-text-tertiary">{decision.score}</span>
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
