/**
 * 选中的路线此刻实际要走哪条路线。纯函数：新任务解析(resolver.ts)与撞配额时的提议(switchOffer.ts)共用。
 */
import {
  expandMergedSources,
  findModelGroupRoute,
  modelGroupHoursMatch,
  type ModelGroupAppliedException,
  type ModelGroupRoute,
  type ModelGroupSelection,
  type ModelGroupsConfig,
} from '../../shared/modelGroups.js';

/** 本机此刻的整点与星期(Date#getDay)。 */
interface LocalTime { hour: number; day: number }

function hoursTarget(route: ModelGroupRoute, at: LocalTime): string | null {
  for (const item of route.exceptions ?? []) {
    if (item.when.type === 'hours' && item.use !== 'vision' && modelGroupHoursMatch(item.when, at.hour, at.day)) return item.use.routeId;
  }
  return null;
}

/**
 * 时段例外(可只在一周里的某几天)：落在时段里就改走另一条路线，那条路线自己的时段例外接着看。指向的路线不存在或绕回走过的路线时，
 * 整条改道作废，按原路线照常选。
 */
function followHours(start: ModelGroupRoute, config: ModelGroupsConfig, at: LocalTime) {
  const visited = new Set([start.id]);
  const via: ModelGroupAppliedException[] = [];
  let route = start;
  for (let targetId = hoursTarget(route, at); targetId; targetId = hoursTarget(route, at)) {
    const next = config.routes.find((item) => item.id === targetId);
    if (!next || visited.has(next.id)) return { route: start, via: [] };
    visited.add(next.id);
    via.push({ type: 'hours', viaRouteName: next.name });
    route = next;
  }
  return { route, via };
}

/**
 * 选中的路线此刻实际要走的路线：先看时段例外，推理强度取最后走的那条路线的。组已删除为 missing。
 * 新任务解析与撞配额时的「换来源继续」共用这一份。
 */
export function modelGroupRouteFor(
  config: ModelGroupsConfig,
  selection: ModelGroupSelection,
  now: number,
):
  | { outcome: 'missing'; groupName: string }
  | { outcome: 'found'; groupName: string; route: ModelGroupRoute; via: ModelGroupAppliedException[] } {
  const base = findModelGroupRoute(config, selection);
  if (!base) return { outcome: 'missing', groupName: '' };
  const date = new Date(now);
  const { route, via } = followHours(base, config, { hour: date.getHours(), day: date.getDay() });
  // 供应商路由在某个模型上的展开：说明里写那条供应商路由的名字(用户认识的是它)，模型名另有一栏。
  // 引用合并的供应商的那几行在这里换成真实成员：解析、换来源、任务中途重评拿到的都是同一份展开后的路线。
  return { outcome: 'found', groupName: base.parent?.name ?? base.name, route: expandMergedSources(route, config), via };
}
