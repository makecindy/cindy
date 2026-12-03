/**
 * Arena 模型榜与“本机能不能用”的连接层。
 *
 * 数据来自随包目录 `@cindy/model-providers` 的 `reference/arena-frontier.json`；
 * 可用性来自当次活动目录（供应商连接态 × 引擎 × 模型 × 推理档）。
 * 这一层只做连接，不发请求、不判断策略。
 */
import { arenaFrontier } from './routePolicy.js';
import type { ArenaBoard } from './routePolicy.js';

export interface CatalogRouteEntry {
  engine: string;
  provider: string;
  model: string;
  /** 目录里该组合声明的推理档；空数组表示不限制。 */
  efforts: readonly string[];
}

export interface LeaderboardRoute {
  engine: string;
  provider: string;
  effort: string | null;
}

export interface LeaderboardRow {
  /** Arena 榜上的模型名（可能带档位后缀，如 “Claude Opus 5.5 (Max)”）。 */
  label: string;
  model: string;
  effort: string | null;
  index: number;
  usdPerTask: number | null;
  /** 本机可调动的路线；空数组表示这个模型在本机用不了。 */
  routes: LeaderboardRoute[];
}

export interface Leaderboard {
  board: ArenaBoard;
  source: string;
  asOf: string;
  capturedAt: string;
  total: number;
  availableCount: number;
  rows: LeaderboardRow[];
}

interface ArenaTableShape {
  source: string;
  asOf: string;
  capturedAt: string;
  boards: Record<string, { url: string; rows: Array<[string, string | null, number, number | null]> }>;
  matches: Record<string, string>;
}

const arena = arenaFrontier as unknown as ArenaTableShape;

/** 模型 id → Arena 榜上的展示名。没有映射就是没有可比分数，不猜。 */
export function arenaNameFor(modelId: string): string | null {
  return arena.matches[modelId] ?? null;
}

/**
 * 把榜上的每一行与活动目录对齐。
 * `onlyAvailable` 为真时只返回本机至少有一条路线的模型。
 */
export function buildLeaderboard(
  entries: readonly CatalogRouteEntry[],
  board: ArenaBoard,
  options: { onlyAvailable?: boolean } = {},
): Leaderboard {
  const routesByArenaName = new Map<string, LeaderboardRoute[]>();
  for (const entry of entries) {
    const name = arenaNameFor(entry.model);
    if (!name) continue;
    const list = routesByArenaName.get(name) ?? [];
    const efforts = entry.efforts.length ? entry.efforts : [null];
    for (const effort of efforts) {
      const route: LeaderboardRoute = { engine: entry.engine, provider: entry.provider, effort };
      if (!list.some((item) => item.engine === route.engine
        && item.provider === route.provider && item.effort === route.effort)) {
        list.push(route);
      }
    }
    routesByArenaName.set(name, list);
  }

  const rows: LeaderboardRow[] = [];
  for (const [label, effort, index, usdPerTask] of arena.boards[board]?.rows ?? []) {
    const routes = routesByArenaName.get(label) ?? [];
    if (options.onlyAvailable && routes.length === 0) continue;
    rows.push({ label, model: label, effort, index, usdPerTask, routes });
  }

  return {
    board,
    source: arena.source,
    asOf: arena.asOf,
    capturedAt: arena.capturedAt,
    total: rows.length,
    availableCount: rows.filter((row) => row.routes.length > 0).length,
    rows,
  };
}
