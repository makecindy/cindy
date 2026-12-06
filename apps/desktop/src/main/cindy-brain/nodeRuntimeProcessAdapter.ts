/** Platform-neutral private transport and environment for approved Node plugins. */
import {
  GHOST_HARNESS_HOST_MODEL_CONTEXT_WINDOW_ENV, GHOST_HARNESS_HOST_MODEL_ID_ENV,
  GHOST_HARNESS_HOST_MODEL_MAX_OUTPUT_TOKENS_ENV, GHOST_HARNESS_HOST_MODEL_PROTOCOL_ENV,
  GHOST_HARNESS_HOST_MODEL_PROXY_TOKEN_ENV, GHOST_HARNESS_HOST_MODEL_PROXY_URL_ENV,
} from '@cindy/plugin-protocol';
import { EventEmitter } from 'node:events';
import type { NodeWorkerProcess, NodeWorkerStartupObservation, NodeWorkerStartupState } from './nodeRuntimeBroker.js';
export interface PluginNodeProcess extends Pick<NodeJS.EventEmitter, 'on' | 'removeListener'> {
  stdout: NodeWorkerProcess['stdout'] | null;
  stderr: NodeWorkerProcess['stderr'] | null;
  pid?: number;
  postMessage(message: unknown): void;
  kill(): boolean;
}
const HOST_MODEL_ENV_NAMES = new Set<string>([
  GHOST_HARNESS_HOST_MODEL_CONTEXT_WINDOW_ENV, GHOST_HARNESS_HOST_MODEL_ID_ENV,
  GHOST_HARNESS_HOST_MODEL_MAX_OUTPUT_TOKENS_ENV, GHOST_HARNESS_HOST_MODEL_PROTOCOL_ENV,
  GHOST_HARNESS_HOST_MODEL_PROXY_TOKEN_ENV, GHOST_HARNESS_HOST_MODEL_PROXY_URL_ENV,
]);

/** A defined override (even empty) identifies a task harness, not a generic plugin child. */
export function applyHarnessModelEnv(env: NodeJS.ProcessEnv, overrideEnv?: Readonly<Record<string, string>>): void {
  if (overrideEnv === undefined) return;
  for (const name of Object.keys(env)) {
    if (HOST_MODEL_ENV_NAMES.has(name.toUpperCase())) delete env[name];
  }
  Object.assign(env, overrideEnv);
}

export function pluginNodeEnvironment(
  ghostId: string,
  inherited: NodeJS.ProcessEnv = process.env,
  inheritEnv = false,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  if (inheritEnv) return { ...inherited, CINDY_GHOST_ID: ghostId };
  // 不继承 API key / token 等宿主环境变量。Node 本身仍有用户级本机权限，
  // 这里只是在“无意泄露宿主秘密”和“系统运行必需变量”之间取最小集合。
  const inheritedKeys = [
    'PATH',
    'PATHEXT',
    'ComSpec',
    'SystemRoot',
    'SystemDrive',
    'ProgramData',
    'WINDIR',
    'TMPDIR',
    'TEMP',
    'TMP',
    'LANG',
    'LC_ALL',
    // 用户身份路径变量（是路径不是秘密）：gh / git 等 CLI 依赖它们定位用户级
    // 配置。gh 会按 GH_CONFIG_DIR → XDG_CONFIG_HOME → 平台默认目录查找；
    // Windows 上默认目录依赖 APPDATA / 用户目录，缺少这些变量会让 keyring 里明明
    // 有登录的 gh 仍误报“未登录”。HOME 是 Unix 侧同义变量，一并透传。
    'HOME',
    'USERPROFILE',
    'APPDATA',
    'LOCALAPPDATA',
    'HOMEDRIVE',
    'HOMEPATH',
    // gh 允许用 GH_CONFIG_DIR 指定自定义配置目录；同属路径类变量，不含秘密。
    'GH_CONFIG_DIR',
    // XDG_CONFIG_HOME 也可指定 gh 配置目录，且在 Windows 上同样可能优先于 APPDATA。
    'XDG_CONFIG_HOME',
    // Linux 图形会话定位变量（显示器名、socket 与 cookie 路径，不含秘密）：缺少它们时
    // 插件或其代启的 CLI 打不开浏览器（如 agy 的 Google 登录报“没有图形界面”）。
    // 与 cindy-make/testRunner 的桌面会话清单同一口径；macOS/Windows 上不存在，透传为空。
    'DISPLAY',
    'WAYLAND_DISPLAY',
    'XAUTHORITY',
    'XDG_RUNTIME_DIR',
    'XDG_SESSION_TYPE',
    'XDG_CURRENT_DESKTOP',
    'XDG_SESSION_DESKTOP',
    'DESKTOP_SESSION',
    'DBUS_SESSION_BUS_ADDRESS',
  ] as const;
  const env: NodeJS.ProcessEnv = {
    CINDY_GHOST_ID: ghostId,
    // 不暴露安装目录路径——插件通过 __dirname 定位自身资源即可。
    // 显式传路径会降低篡改 ghost.json/trust 的门槛(相对路径写入已
    // 靠 cwd=tmpdir 阻断,但绝对路径仍可达;减少攻击面)。
  };
  for (const key of inheritedKeys) {
    const value = readInheritedEnv(inherited, key, platform);
    if (value !== undefined) env[key] = value;
  }

return env;
}

/**
 * Merges optional extra env vars (such as local toolchain thread caps for ACP harnesses)
 * into a prepared environment without overwriting keys already defined. Matches keys
 * case-insensitively on Windows where environment variable names are case-insensitive.
 */
export function mergeMissingEnv(
  env: NodeJS.ProcessEnv,
  extraEnv: Record<string, string> | undefined,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  if (!extraEnv) return env;
  const entries = Object.entries(extraEnv);
  if (entries.length === 0) return env;
  const existingUpper = platform === 'win32'
    ? new Set(Object.keys(env).filter((k) => env[k] !== undefined).map((k) => k.toUpperCase()))
    : null;
  for (const [key, value] of entries) {
    if (existingUpper) {
      const upper = key.toUpperCase();
      if (existingUpper.has(upper)) continue;
      env[key] = value;
      existingUpper.add(upper);
    } else if (env[key] === undefined) {
      env[key] = value;
    }
  }
  return env;
}

/**
 * Windows 的环境变量名大小写不敏感，但调用方常把 `process.env` 复制成普通对象后交进来
 * (Desktop 为剥离继承的代理这么做)；复制会保留宿主原始拼写，常见的是 `Path`。此时按白名单
 * 的规范拼写 `PATH` 直接取值会整项漏掉，插件 Node worker 就丢失系统路径——
 * `spawn node` / `spawn taskkill` 一律 ENOENT(Issue 15390)。Windows 上按大小写不敏感匹配
 * 并保留白名单拼写写回；POSIX 的环境变量名大小写敏感，保持精确匹配。
 */
function readInheritedEnv(
  inherited: NodeJS.ProcessEnv,
  key: string,
  platform: NodeJS.Platform,
): string | undefined {
  const exact = inherited[key];
  if (exact !== undefined || platform !== 'win32') return exact;
  const lowered = key.toLowerCase();
  for (const candidate of Object.keys(inherited)) {
    if (candidate.toLowerCase() === lowered) {
      const value = inherited[candidate];
      if (value !== undefined) return value;
    }
  }
  return undefined;
}

export function adaptPluginNodeProcess(
  child: PluginNodeProcess,
  isChild: boolean,
  probeProcess: (pid: number, signal: 0) => unknown = (pid, signal) => process.kill(pid, signal),
  signalProcess: (pid: number, signal: NodeJS.Signals) => unknown = (pid, signal) => process.kill(pid, signal),
  platform?: NodeJS.Platform,
): NodeWorkerProcess {
  const stdout = child.stdout;
  const stderr = child.stderr;
  if (!stdout || !stderr) {
    child.kill();
    throw new Error('Node utilityProcess 没有可用的 stdout/stderr');
  }

  const events = new EventEmitter();
  const controlListeners = new Set<(message: unknown) => void>();
  const startupObservationListeners = new Set<
    (observation: NodeWorkerStartupObservation) => void
  >();
  let nativeSpawnObservation: NodeWorkerStartupObservation | null = null;
  let destroyed = false;
  let exited = false;
  let killed = false;
  let ready = false;
  let messageCount = 0;
  let readySeen = false;
  const readNativePid = (): number | undefined => {
    try {
      const value = child.pid;
      return typeof value === 'number' && Number.isInteger(value) && value > 0
        ? value
        : undefined;
    } catch {
      return undefined;
    }
  };
  // Keep lifecycle identity separate from diagnostic observer state. An observed
  // PID may disappear from utilityProcess before its exit notification arrives.
  let processPid = readNativePid();
  const publishNativeSpawnObservation = (pid = readNativePid()): void => {
    try {
      if (nativeSpawnObservation) return;
      const observation: NodeWorkerStartupObservation = {
        stage: 'utility-process-spawned',
        ...(pid !== undefined ? { pid } : {}),
      };
      nativeSpawnObservation = observation;
      for (const listener of startupObservationListeners) {
        try {
          listener(observation);
        } catch {
          // 诊断 observer 不能中断原有 ready/spawn 传播。
        }
      }
    } catch {
      // 整条 native-spawn diagnostic 发布链 fail-open。
    }
  };
  const onMessage = (message: unknown) => {
    if (exited) return;
    messageCount += 1;
    if (
      !ready &&
      message &&
      typeof message === 'object' &&
      !Array.isArray(message) &&
      (message as Record<string, unknown>).type === 'ready'
    ) {
      ready = true;
      readySeen = true;
      events.emit('spawn');
      // 子进程原样模式:就绪后一律不再收消息——它没有任何上行控制资格。
      if (isChild) child.removeListener('message', onMessage);
      return;
    }
    // 普通模式就绪后,parentPort 只承载引导层的子进程控制帧;帧形状由
    // broker 侧 parseGhostNodeChildToHostMessage 严格把关,不合形静默丢。
    if (ready && !isChild) {
      controlListeners.forEach((listener) => listener(message));
    }
  };
  try {
    child.on('spawn', () => {
      processPid ??= readNativePid();
      publishNativeSpawnObservation();
    });
  } catch {
    // native spawn observer 安装失败不得影响 adapter 构造。
  }
  try {
    const initialPid = readNativePid();
    if (initialPid !== undefined) publishNativeSpawnObservation(initialPid);
  } catch {
    // PID 只用于诊断；getter 异常不得影响 adapter 构造。
  }
  child.on('message', onMessage);
  const settleExit = (code: number | null): void => {
    if (exited) return;
    exited = true;
    destroyed = true;
    killed = true;
    events.emit('exit', code, null);
  };
  child.on('exit', settleExit);
  child.on('error', (type, location) => {
    if (exited) return;
    events.emit('error', new Error(`Node utilityProcess ${type} at ${location}`));
  });

  const adapter = {
    stdin: {
      get destroyed() {
        return destroyed;
      },
      write(chunk: string): boolean {
        if (destroyed) return false;
        // 原样子进程走 base64 字节口(chunk 可能切坏多字节字符);
        // 普通 worker 保持 utf8 文本口(逐行 JSON,旧行为零变化)。
        child.postMessage(isChild ? { type: 'stdin-b64', chunk } : { type: 'stdin', chunk });
        return true;
      },
    },
    stdout,
    stderr,
    readStartupState(): NodeWorkerStartupState {
      return { messageCount, readySeen, adapterReady: ready };
    },
    onStartupObservation(listener: (observation: NodeWorkerStartupObservation) => void): void {
      if (nativeSpawnObservation) {
        try {
          listener(nativeSpawnObservation);
        } catch {
          // native spawn 可能早于 broker 订阅；安全回放仍须 fail-open。
        }
      }
      startupObservationListeners.add(listener);
    },
    onControl(listener: (message: unknown) => void): void {
      controlListeners.add(listener);
    },
    sendControl(message: unknown): boolean {
      if (destroyed) return false;
      child.postMessage(message);
      return true;
    },
    get pid() {
      return child.pid;
    },
    get killed() {
      return killed;
    },
    reconcileExit(): boolean {
      // A kill request, unknown PID or permission error does not prove absence.
      // A reused PID also remains charged: existence cannot establish its identity.
      processPid ??= readNativePid();
      if (!exited && processPid !== undefined) {
        try {
          probeProcess(processPid, 0);
        } catch (error) {
          if (error && typeof error === 'object' && 'code' in error && error.code === 'ESRCH') {
            settleExit(null);
          }
        }
      }
      return exited;
    },
    on(event: 'exit' | 'error', listener: (...args: unknown[]) => void) {
      events.on(event, listener);
      return adapter;
    },
    once(event: 'spawn' | 'exit' | 'error', listener: (...args: unknown[]) => void) {
      events.once(event, listener);
      return adapter;
    },
    off(event: 'exit', listener: (code: number | null, signal: string | null) => void) {
      events.off(event, listener);
      return adapter;
    },
    kill(signal?: NodeJS.Signals): boolean {
      if (exited) return false;
      destroyed = true;
      killed = true;
      const pid = readNativePid();
      // Electron 的 utilityProcess.kill() 在 macOS/POSIX 上会同步等待子进程退出，
      // 阻塞主线程事件循环；stopAndWait 依次停多个进程时会被串行拖过超时线。
      // POSIX 侧直接用 process.kill 发信号（0ms 非阻塞、多进程并行收尾），
      // Windows 侧常规停止仍走 child.kill()，SIGKILL 走直接强杀。
      const activePlatform = platform ?? process.platform;
      const targetSignal: NodeJS.Signals | null =
        signal === 'SIGKILL'
          ? 'SIGKILL'
          : activePlatform !== 'win32'
            ? (signal ?? 'SIGTERM')
            : null;
      if (targetSignal !== null && pid !== undefined) {
        try {
          signalProcess(pid, targetSignal);
          return true;
        } catch (error) {
          if (error && typeof error === 'object' && 'code' in error && error.code === 'ESRCH') {
            return false;
          }
          // 权限拒绝或平台不支持时落回 utilityProcess 自带的终止。
        }
      }
      return child.kill();
    },
  };
  return adapter as NodeWorkerProcess;
}
