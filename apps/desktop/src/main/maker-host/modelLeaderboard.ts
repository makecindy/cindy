/**
 * 榜单连接层已移进 `@cindy/model-providers`（renderer 也需要读它，不能引 main 代码）。
 * 这里保留转发，供 main 侧已有调用点使用。
 */
export {
  buildLeaderboard,
  arenaNameFor,
  type CatalogRouteEntry,
  type Leaderboard,
  type LeaderboardRow,
  type LeaderboardRoute,
} from '@cindy/model-providers';
