/**
 * session-agent-switch:位置提示行(switchReason='start-failed')只说明「这一轮实际跑在哪」,
 * 不是引擎切换边界:没起来的那台从没跑起来,跨过它复制历史不会混引擎,也不该拦住
 * 回退/分叉/停泊绑定。真正的边界行(带交接正文)照旧按边界处理。
 *
 * content 是 JSON,SQL 侧按字段过滤用 json_extract,行扫描侧用 isPositionHintContent。
 */

/** 位置提示行的标记:供应商组换机后那一台没启动成功,补的一条只说明去向的行。 */
export const POSITION_HINT_SWITCH_REASON = 'start-failed';

/**
 * SQL 片段:排除位置提示行。单表查询里 content 不会被 JOIN 遮蔽;
 * content 不是合法 JSON(或为空)时保守地当普通边界行,不放过任何真实切换。
 */
export const NOT_POSITION_HINT_SQL =
  `COALESCE(json_extract(CASE WHEN json_valid(content) THEN content END, '$.switchReason'), '') != '${POSITION_HINT_SWITCH_REASON}'`;

/** 这行是不是只说明去向的位置提示行(不是引擎切换边界)。 */
export function isPositionHintContent(content: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content) as unknown;
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  return (parsed as { switchReason?: unknown }).switchReason === POSITION_HINT_SWITCH_REASON;
}
