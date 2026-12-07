/**
 * Claude done 事件载荷的成功判定。
 *
 * Claude 的 done 与 pi/codex 不同,不带显式 status 字段,成功与否只能由
 * is_error 与 silentStop 推断:silentStop 是自动续跑的中间态,不是终态;
 * is_error === true 是引擎显式报错。放在 maker-shared 是因为 host
 * (turn-executor)与 desktop(轮终计划收敛)都要用,而 host 测试环境的
 * electron mock 不能牵入 desktop 主进程模块。
 */
export function isSuccessfulClaudeDoneEventData(data: unknown): boolean {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
  const done = data as { silentStop?: unknown; is_error?: unknown };
  if (done.silentStop === true) return false;
  return done.is_error !== true;
}
