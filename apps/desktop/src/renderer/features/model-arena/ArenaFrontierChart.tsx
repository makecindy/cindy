/**
 * Pareto 前沿图：横轴是每任务中位成本（对数），纵轴是 Arena 指数。
 *
 * 三类点分开画，不再是一片看不出差别的圆点：
 *   - 前沿点：实心 + 白环，它们连成那条“同等质量里最便宜”的线；
 *   - 本机可用但不在前沿：空心圆，说明“能跑，但不是这个价位的最优”；
 *   - 未连接：浅灰小点，只作背景分布。
 *
 * 交互：悬停出信息卡（模型、档位、指数、$/任务、本机路线），点击钉住，
 * 同时通知外面的列表高亮同一行——两边指同一条数据。
 *
 * 标签用「贪心分道」安置：四个纵向槽位，逐个找不与同槽标签重叠的位置，
 * 四个都占满就放弃该标签，而不是叠在一起看不清。
 */
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import type { LeaderboardRow } from '@cindy/model-providers';
import { ProviderLogoMark } from '@/components/icons/ProviderLogoMark';

const WIDTH = 640;
const HEIGHT = 300;
const PAD = { top: 18, right: 132, bottom: 34, left: 46 };
const LABEL_LANES = [-10, 16, -26, 32, -44, 50];
const LABEL_CHAR_PX = 6.6;

interface Point {
  row: LeaderboardRow;
  key: string;
  x: number;
  y: number;
  available: boolean;
  frontier: boolean;
}

interface ChartLabel {
  key: string;
  x: number;
  y: number;
  text: string;
  toLeft: boolean;
  dy: number;
}

const rowKey = (row: LeaderboardRow) => `${row.label}|${row.effort ?? ''}`;

/**
 * 按模型名归到厂商，用来画品牌 logo。认不出来的就不画 logo，退回普通圆点——
 * 猜错品牌比没有 logo 更糟。
 */
const LAB_PREFIXES: Array<[RegExp, string]> = [
  [/^Claude/i, 'anthropic'],
  [/^(GPT|o\d)/i, 'openai'],
  [/^Gemini/i, 'gemini'],
  [/^DeepSeek/i, 'deepseek'],
  [/^GLM/i, 'zai'],
  [/^Kimi/i, 'moonshot'],
  [/^MiniMax/i, 'minimax'],
  [/^Qwen/i, 'alibaba'],
  [/^Grok/i, 'xai'],
  [/^MiMo/i, 'xiaomimimo'],
  [/^Hy\d?/i, 'tencentcloud'],
  [/^Mistral/i, 'mistral'],
  [/^Nemotron/i, 'nvidia'],
  [/^Seed/i, 'volcengine'],
];

export function labProviderId(modelName: string): string | null {
  for (const [pattern, providerId] of LAB_PREFIXES) {
    if (pattern.test(modelName)) return providerId;
  }
  return null;
}

/** 前沿点：按成本升序，保留分数严格变高的那些。 */
export function frontierRows(rows: readonly LeaderboardRow[]): LeaderboardRow[] {
  const priced = rows
    .filter((row) => typeof row.usdPerTask === 'number')
    .slice()
    .sort((a, b) => (a.usdPerTask as number) - (b.usdPerTask as number) || b.index - a.index);
  const out: LeaderboardRow[] = [];
  let best = -Infinity;
  for (const row of priced) {
    if (row.index > best) {
      best = row.index;
      out.push(row);
    }
  }
  return out;
}

function logScale(min: number, max: number, from: number, to: number) {
  const lo = Math.log10(min);
  const hi = Math.log10(max);
  return (value: number) => {
    const clamped = Math.min(Math.max(value, min), max);
    const ratio = (Math.log10(clamped) - lo) / (hi - lo || 1);
    return from + ratio * (to - from);
  };
}

export function ArenaFrontierChart({
  rows,
  selected,
  onSelect,
}: {
  rows: readonly LeaderboardRow[];
  selected?: string | null;
  onSelect?: (key: string | null) => void;
}) {
  const { t } = useTranslation();
  const [hovered, setHovered] = useState<string | null>(null);

  const model = useMemo(() => {
    const priced = rows.filter((row) => typeof row.usdPerTask === 'number' && (row.usdPerTask as number) > 0);
    if (priced.length < 2) return null;
    const costs = priced.map((row) => row.usdPerTask as number);
    const scores = priced.map((row) => row.index);
    const minCost = Math.min(...costs);
    const maxCost = Math.max(...costs);
    const minScore = Math.floor(Math.min(...scores) / 50) * 50;
    const maxScore = Math.ceil(Math.max(...scores) / 50) * 50;
    const x = logScale(Math.max(minCost * 0.9, 0.005), maxCost * 1.2, PAD.left, WIDTH - PAD.right);
    const y = (index: number) =>
      HEIGHT - PAD.bottom - ((index - minScore) / (maxScore - minScore || 1)) * (HEIGHT - PAD.top - PAD.bottom);
    const frontierKeys = new Set(frontierRows(priced).map(rowKey));
    const points: Point[] = priced.map((row) => ({
      row,
      key: rowKey(row),
      x: x(row.usdPerTask as number),
      y: y(row.index),
      available: row.routes.length > 0,
      frontier: frontierKeys.has(rowKey(row)),
    }));
    const frontier = points
      .filter((point) => point.frontier)
      .sort((a, b) => (a.row.usdPerTask as number) - (b.row.usdPerTask as number));

    // 有品牌 logo 的点会盖一块 18×18 的芯片，标签必须连它一起避开，否则文字会压到图标上。
    const logoBoxes = frontier
      .filter((point) => labProviderId(point.row.label) !== null)
      .map((point) => ({ x0: point.x - 9.5, x1: point.x + 9.5, y0: point.y - 9.5, y1: point.y + 9.5 }));
    const occupied: Array<{ lane: number; from: number; to: number }> = [];
    const labels: ChartLabel[] = [];
    for (const point of frontier) {
      const text = `${point.row.label}${point.row.effort ? ` (${point.row.effort})` : ''}`;
      const toLeft = point.x > WIDTH - PAD.right - 60;
      const width = text.length * LABEL_CHAR_PX + 10;
      const from = toLeft ? point.x - 9 - width : point.x + 9;
      const to = from + width;
      const lane = LABEL_LANES.findIndex((dy) => {
        const y0 = point.y + dy - 6;
        const y1 = point.y + dy + 6;
        if (occupied.some((item) => item.lane === LABEL_LANES.indexOf(dy) && !(to < item.from || from > item.to))) {
          return false;
        }
        return !logoBoxes.some((box) => !(to < box.x0 || from > box.x1) && !(y1 < box.y0 || y0 > box.y1));
      });
      if (lane === -1) continue;
      occupied.push({ lane, from, to });
      labels.push({ key: point.key, x: point.x, y: point.y, text, toLeft, dy: LABEL_LANES[lane] });
    }

    const span = maxScore - minScore || 1;
    const step = [50, 100, 200, 250, 500].find((candidate) => span / candidate <= 4) ?? 500;
    const ticks: number[] = [];
    for (let value = Math.ceil(minScore / step) * step; value <= maxScore; value += step) ticks.push(value);
    const costTicks = [0.01, 0.1, 1, 10, 100]
      .filter((value) => value >= Math.max(minCost * 0.9, 0.005) && value <= maxCost * 1.2);
    return { points, frontier, labels, ticks, costTicks, x, y };
  }, [rows]);

  if (!model) {
    return <p className="px-4 py-3 text-sm text-text-secondary">{t('modelArena.chartEmpty')}</p>;
  }

  const { points, frontier, labels, ticks, costTicks, x, y } = model;
  const activeKey = hovered ?? selected ?? null;
  const active = activeKey ? points.find((point) => point.key === activeKey) : undefined;

  return (
    <div className="px-4 pb-2 pt-3">
      <div className="mb-1 flex flex-wrap items-baseline justify-between gap-2">
        <span className="text-13 text-text-primary">{t('modelArena.chartTitle')}</span>
        <span className="flex items-center gap-3 text-11 text-text-tertiary">
          <span className="flex items-center gap-1">
            <svg width="16" height="8" aria-hidden="true">
              <line x1="1" y1="4" x2="15" y2="4" stroke="currentColor" strokeWidth="2" />
              <circle cx="8" cy="4" r="2.5" fill="currentColor" />
            </svg>
            {t('modelArena.frontierLegend')}
          </span>
          <span className="flex items-center gap-1">
            <svg width="10" height="10" aria-hidden="true"><circle cx="5" cy="5" r="3.2" fill="currentColor" /></svg>
            {t('modelArena.availableLegend')}
          </span>
          <span className="flex items-center gap-1">
            <svg width="10" height="10" aria-hidden="true">
              <circle cx="5" cy="5" r="3" fill="none" stroke="currentColor" strokeWidth="1.4" />
            </svg>
            {t('modelArena.offFrontierLegend')}
          </span>
        </span>
      </div>

      <div className="relative">
        <svg
          viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
          // 用 viewBox 的宽高比撑满宽度：固定高度会横向留白，logo 和悬停卡的百分比定位就会偏。
          className="w-full"
          style={{ aspectRatio: `${WIDTH} / ${HEIGHT}` }}
          role="img"
          aria-label={t('modelArena.chartAria')}
          onPointerLeave={() => setHovered(null)}
        >
          {ticks.map((tick) => (
            <g key={tick}>
              <line x1={PAD.left} x2={WIDTH - PAD.right} y1={y(tick)} y2={y(tick)} stroke="var(--border-subtle)" strokeWidth="1" />
              <text x={PAD.left - 8} y={y(tick) + 4} textAnchor="end" fontSize="10" fill="var(--text-tertiary)">
                {tick.toLocaleString()}
              </text>
            </g>
          ))}
          {costTicks.map((tick) => (
            <text key={tick} x={x(tick)} y={HEIGHT - PAD.bottom + 16} textAnchor="middle" fontSize="10" fill="var(--text-tertiary)">
              {`$${tick}`}
            </text>
          ))}

          <polyline
            points={frontier.map((point) => `${point.x},${point.y}`).join(' ')}
            fill="none"
            stroke="var(--text-primary)"
            strokeOpacity={active ? 0.9 : 0.75}
            strokeWidth="2"
            strokeLinejoin="round"
            strokeLinecap="round"
          />

          {points.map((point) => {
            const isActive = point.key === activeKey;
            if (point.frontier) {
              return (
                <g key={point.key}>
                  <circle cx={point.x} cy={point.y} r={isActive ? 6 : 4.5}
                    fill="var(--text-primary)" stroke="var(--surface-elevated)" strokeWidth="1.5" />
                  <circle
                    cx={point.x} cy={point.y} r="11" fill="transparent" className="cursor-pointer"
                    onPointerEnter={() => setHovered(point.key)}
                    onClick={() => onSelect?.(point.key === selected ? null : point.key)}
                  />
                </g>
              );
            }
            if (point.available) {
              return (
                <g key={point.key}>
                  <circle cx={point.x} cy={point.y} r={isActive ? 5 : 3.6}
                    fill="none" stroke="var(--text-secondary)" strokeOpacity={isActive ? 1 : 0.8} strokeWidth="1.4" />
                  <circle
                    cx={point.x} cy={point.y} r="10" fill="transparent" className="cursor-pointer"
                    onPointerEnter={() => setHovered(point.key)}
                    onClick={() => onSelect?.(point.key === selected ? null : point.key)}
                  />
                </g>
              );
            }
            return (
              <circle
                key={point.key} cx={point.x} cy={point.y} r={isActive ? 4 : 2.4}
                fill="var(--text-tertiary)" fillOpacity={isActive ? 0.9 : 0.4}
                className="cursor-pointer"
                onPointerEnter={() => setHovered(point.key)}
                onClick={() => onSelect?.(point.key === selected ? null : point.key)}
              />
            );
          })}

          {/* 信息卡展开时只留当前这条标签，其余让位给卡片，避免文字被压在卡片下面。 */}
          {labels.filter((label) => !activeKey || label.key === activeKey).map((label) => {
            const isActive = label.key === activeKey;
            return (
              <text
                key={`label-${label.key}`}
                x={label.toLeft ? label.x - 9 : label.x + 9}
                y={label.y + label.dy}
                textAnchor={label.toLeft ? 'end' : 'start'}
                fontSize="10"
                fontWeight={isActive ? 600 : 400}
                fill={isActive ? 'var(--text-primary)' : 'var(--text-secondary)'}
                className="pointer-events-none"
              >
                {label.text}
              </text>
            );
          })}
        </svg>

        {/* 前沿点的品牌 logo：盖在圆点上方，pointer-events-none 让悬停继续落到 SVG 上。 */}
        {frontier.map((point) => {
          const lab = labProviderId(point.row.label);
          if (!lab) return null;
          return (
            <div
              key={`logo-${point.key}`}
              className="pointer-events-none absolute flex h-[18px] w-[18px] -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full bg-[var(--surface-elevated)] text-text-secondary ring-1 ring-[var(--border-default)]"
              style={{ left: `${(point.x / WIDTH) * 100}%`, top: `${(point.y / HEIGHT) * 100}%` }}
            >
              <ProviderLogoMark providerId={lab} size={11} />
            </div>
          );
        })}

        {active && (
          <div
            className="pointer-events-none absolute z-10 w-[220px] rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated)] p-2.5 shadow-[shadow:var(--shadow-menu)]"
            style={{
              // 默认放在点下方；只有靠近底部（放不下）时才翻到上方。
              left: `calc(${(active.x / WIDTH) * 100}% ${active.x > WIDTH * 0.62 ? '- 208px' : '+ 12px'})`,
              top: `calc(${(active.y / HEIGHT) * 100}% ${active.y > HEIGHT * 0.74 ? '- 14px' : '+ 14px'})`,
              transform: active.y > HEIGHT * 0.74 ? 'translateY(-100%)' : 'none',
            }}
          >
            <div className="text-12 font-medium text-text-primary">
              {active.row.label}{active.row.effort ? ` (${active.row.effort})` : ''}
            </div>
            <div className="mt-1 flex items-baseline gap-2 text-11 text-text-secondary">
              <span className="tabular-nums">{active.row.index}</span>
              <span className="text-text-tertiary">·</span>
              <span className="tabular-nums">{active.row.usdPerTask === null ? '—' : `$${active.row.usdPerTask.toFixed(2)}`}</span>
              <span className="text-text-tertiary">/ {t('modelArena.perTask')}</span>
            </div>
            <div className="mt-1.5 text-11 text-text-tertiary">
              {active.available
                ? t('modelArena.routesHere', { count: active.row.routes.length })
                : t('modelArena.notConnected')}
            </div>
            {active.available && (
              <ul className="mt-1 m-0 list-none space-y-0.5 p-0 text-11 text-text-secondary">
                {active.row.routes.slice(0, 3).map((route) => (
                  <li key={`${route.engine}-${route.provider}-${route.effort ?? ''}`} className="truncate">
                    {route.engine} · {route.provider}{route.effort ? ` · ${route.effort}` : ''}
                  </li>
                ))}
                {active.row.routes.length > 3 && (
                  <li className="text-text-tertiary">+{active.row.routes.length - 3}</li>
                )}
              </ul>
            )}
          </div>
        )}
      </div>
      <p className="m-0 text-11 text-text-tertiary">{t('modelArena.chartHint')}</p>
    </div>
  );
}
