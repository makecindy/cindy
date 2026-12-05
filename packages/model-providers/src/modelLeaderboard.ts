/**
 * Arena 模型榜与“本机能不能用”的连接层。
 *
 * 数据来自随包目录 `@cindy/model-providers` 的 `reference/arena-frontier.json`；
 * 可用性来自当次活动目录（供应商连接态 × 引擎 × 模型 × 推理档）。
 * 这一层只做连接，不发请求、不判断策略。
 */
import { arenaFrontier, boardForTaskType, normalizeEffortName } from './routePolicy.js';
import type { ArenaBoard, RouteTaskType } from './routePolicy.js';

function isArenaBoard(value: string): value is ArenaBoard {
  return value === 'code' || value === 'work' || value === 'chat';
}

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

/**
 * 档位名两边写法不同（Arena `xHigh` / 目录 `xhigh`、Arena `Max` / 目录 `max`）：
 * 比较前统一成小写字母数字。空值表示“该行不区分档位”。
 */
/** 与策略层共用同一份归一逻辑，避免榜单与选路对档位的判断分叉。 */
export function normalizeEffort(value: string | null | undefined): string | null {
  return normalizeEffortName(value);
}

function rowsForModel(
  modelId: string,
  board?: ArenaBoard,
): Array<{ label: string; effort: string | null; index: number; usdPerTask: number | null }> {
  const name = arenaNameFor(modelId);
  if (!name) return [];
  const rows: Array<{ label: string; effort: string | null; index: number; usdPerTask: number | null }> = [];
  for (const table of board ? [arena.boards[board]] : Object.values(arena.boards)) {
    for (const [label, effort, index, usdPerTask] of table.rows) {
      if (label !== name) continue;
      if (rows.some((row) => row.effort === effort)) continue;
      rows.push({ label, effort, index, usdPerTask });
    }
  }
  return rows;
}

/**
 * 某条具体路线的每任务成本（美分），口径为 Arena 每任务中位成本。
 *
 * 只认同名行：档位对得上就用那一行；行本身不分档位也用；对不上时取该模型所有行的
 * **最高**成本 —— 成本上限只允许高估，不能靠便宜档位的价格给贵档位兜底。
 * 没有可核对的数字时返回 undefined（未知，不是 0）。
 */
export function arenaCostCentsFor(
  modelId: string,
  effort: string | null | undefined,
  taskTypeOrBoard?: RouteTaskType,
): number | undefined {
  // 成本要取同一张榜的：文档/问答任务拿 Coding 榜的价格会把预算算错。
  const board = taskTypeOrBoard === undefined
    ? undefined
    : (boardForTaskType(taskTypeOrBoard) ?? (isArenaBoard(taskTypeOrBoard) ? taskTypeOrBoard : undefined));
  const rows = rowsForModel(modelId, board)
    .filter((row) => row.usdPerTask !== null && Number.isFinite(row.usdPerTask));
  if (rows.length === 0) return undefined;
  const target = normalizeEffort(effort);
  const exact = rows.filter((row) => target === null
    || row.effort === null
    || normalizeEffort(row.effort) === target);
  const pool = exact.length ? exact : rows;
  const ceiling = Math.max(...pool.map((row) => row.usdPerTask as number));
  const cents = Math.ceil(ceiling * 100);
  return Number.isSafeInteger(cents) && cents >= 0 ? cents : undefined;
}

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
    // 目录没声明档位时给 null：这条路线只表示“模型可用”，不替任何档位背书。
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
    const target = normalizeEffort(effort);
    // 只认档位对得上的路线：本机只有 high 时，Max 那行不能算可用。
    // 榜上写了档位，就只认声明了同一档的路线；榜上没写档位（评的是模型本身）时，
    // 本机任何一个可执行档位都算这条模型的可用路线。
    const matched = (routesByArenaName.get(label) ?? []).filter((route) => target === null
      ? route.effort !== null
      : normalizeEffort(route.effort) === target);
    if (options.onlyAvailable && matched.length === 0) continue;
    rows.push({ label, model: label, effort, index, usdPerTask, routes: matched });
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
