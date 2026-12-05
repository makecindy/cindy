/**
 * 应用退出时给收尾重扫与常驻执行体停止共用的总预算。
 *
 * 只在这一处定义，退出流程与常驻监督器引用同一个常量，避免两套时限。
 */
export const QUIT_RESWEEP_BUDGET_MS = 2_500;
export const QUIT_RESWEEP_INTERVAL_MS = 400;
