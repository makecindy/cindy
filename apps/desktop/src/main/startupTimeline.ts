/**
 * 冷启动里程碑计时:一行一个里程碑,`t+<ms>` 相对本进程启动。
 *
 * 用来回答「打开 Cindy 到远程电脑显示在线花了多久、卡在哪一跳」:端点清单 → 建窗口 →
 * 鉴权完成 → 拿到 device-link 持有权 → relay 上线 → 第一份设备目录。每个里程碑只打一次
 * (重连 / 刷新不再记),所以读日志时一眼能看出整条链。renderer 侧首台设备 bootstrap 完成的
 * 那条以 renderer 启动为基准,单独打在 `device-link-remote-projects` 作用域里。
 *
 * 只记名字和毫秒,不带设备名、账号或路径。
 */

import { createLogger } from './logger';
import { readStartupClockAnchor, startupElapsedMs } from './startupClock';

const log = createLogger('startup');
const reached = new Set<string>();
const measured = new Set<string>();
const clock = readStartupClockAnchor();
const launchId = process.env.XDT_PERF_HIDDEN_MAIN_WINDOW === '1'
  && /^[a-f0-9-]{36}$/.test(process.env.XDT_PERF_LAUNCH_ID ?? '')
  ? process.env.XDT_PERF_LAUNCH_ID : undefined;
// Unavailable native creation remains useful as runtime-relative diagnostics.
// Existing packaged t+ readers require an unqualified native-clock milestone.
const evidenceSuffix = (clock.createdMs === null ? ' clock=runtime-uptime' : '')
  + (launchId ? ` pid=${process.pid}` : '');
let clockLogged = false;
function logClockOnce(): void {
  if (clockLogged) return;
  clockLogged = true;
  log.info(`clock source=${clock.createdMs === null ? 'runtime-uptime' : 'electron-creation'}`
    + ` created=${clock.createdMs ?? 'none'} wall=${clock.wallMs} uptime=${clock.uptimeMs}`
    + (launchId ? ` launch=${launchId} pid=${process.pid}` : ''));
}

/** Fixed, payload-free process phases. A phase is logged once per process. */
export type StartupPhaseName =
  | 'plugin-manager-create'
  | 'plugin-first-sync-scan'
  | 'plugin-first-async-scan'
  | 'mcp-local-http-bridge-listen'
  | 'provider-first-model-refresh';

export function measureStartupPhase<T>(name: StartupPhaseName, run: () => T): T {
  if (measured.has(name)) return run();
  measured.add(name);
  const startMs = msSinceProcessStart();
  const started = performance.now();
  const finish = (status: 'ok' | 'error') => {
    const durationMs = Math.round(performance.now() - started);
    logClockOnce();
    log.info(`phase ${name} start+${startMs}ms duration=${durationMs}ms status=${status}${evidenceSuffix}`);
  };
  try {
    const result = run();
    if (result instanceof Promise) {
      return result.then(
        value => { finish('ok'); return value; },
        error => { finish('error'); throw error; },
      ) as T;
    }
    finish('ok');
    return result;
  } catch (error) {
    finish('error');
    throw error;
  }
}

/** 进程启动到现在的毫秒数(整数)。 */
export function msSinceProcessStart(): number {
  return startupElapsedMs(clock, process.uptime() * 1000);
}

/** 记录一个启动里程碑;同名只记第一次。返回是否真的记录了。 */
export function markStartupMilestone(name: string): boolean {
  if (reached.has(name)) return false;
  reached.add(name);
  logClockOnce();
  log.info(`milestone ${name} t+${msSinceProcessStart()}ms${evidenceSuffix}`);
  return true;
}

/** 仅测试:清空已记录的里程碑。 */
export function __resetStartupMilestonesForTests(): void {
  reached.clear();
  measured.clear();
}
