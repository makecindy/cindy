/**
 * PtyManager —— 界面终端与宿主命令/作业共用的 PTY 实现。
 *
 * 设计要点（对照 Codex Desktop `main-cC-d0ezP.js:60513-60647` 的 s1 + h1 class）:
 *
 *   - **session 生命周期绑定创建者**（界面 tab 或宿主托管 owner）：
 *     PTY 在 `create(id, opts)` 时 spawn，在 `dispose(id)` 时 kill；中间用户 `exit`
 *     或程序 crash 触发 onExit，session 保留在 Map 里（`exitState` 填上退出码），
 *     渲染端 overlay 显示 "Process exited with code N" + Restart 按钮。用户点 Restart
 *     就调 `restart(id)`，原地换一个新 PTY，id 不变。
 *
 *   - **input write 微任务级批处理**：xterm.js 的 onData 每个按键都 fire 一次（粘贴
 *     文本时会 fire 一长串），如果直接 IPC → pty.write 会产生 N 次系统调用 + N 次 IPC。
 *     收到的 input 先累积到 `pendingWrites[id]`，schedule 一个 microtask 一次性 flush。
 *     这是 codex L60589-60607 同款模式。
 *
 *   - **owner WebContents 绑定**：每个 session 记录它的 owner（PTY 输出 sink 的目标窗口）。
 *     webContents destroyed 时优先通过 `resolveFallbackOwner` 把 session 转移给接管者
 *     （RSB 独立子窗口销毁 → 主窗接管，PTY 保活）；解析不到活的接管者才 dispose
 *     该 owner 的所有 session（防止用户关窗后 PTY 还在跑、IPC send 又报错）。
 *     注册一次监听（per webContents）即可，复用 `trackedOwners` 去重。
 *
 *   - **OSC stripping 暂不做**：codex 的 u1 函数过滤 cursor 查询响应等。xterm.js
 *     在 renderer 端已能正确处理标准序列，先不加这一层；后续真有需要再补。
 *
 *   - **encoding**：node-pty 默认 utf8，onData 直接给 string，无需 StringDecoder。
 *     codex s1 class 同样没显式包 decoder。
 */

import { StringDecoder } from 'node:string_decoder';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { IPty, IPtyForkOptions, IWindowsPtyForkOptions } from 'node-pty';
import type { WebContents } from 'electron';

import { createLogger } from '../logger.js';
import {
  resolveShellForCreate,
  type ShellId,
  type ResolvedShell,
} from './shellResolver.js';
import { defaultPtySpawn, type PtySpawnFn } from './ptyFactory.js';

const log = createLogger('terminal/pty-manager');

const TERMINAL_NAME = 'xterm-256color';
const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;
// DSH jobs-local/src/index.ts:37/40; only retainOutput managed jobs use these rings.
const OUTPUT_BYTES = 256 * 1024;
const SETTLED_OUTPUT_BYTES = 16 * 1024;
const OUTPUT_CHUNKS = 256;
const READ_BYTES = 64 * 1024;

/** A window or a Host-owned lifetime; a detached reader never owns the process. */
export interface PtyOwner {
  isDestroyed(): boolean;
  once(event: 'destroyed', listener: () => void): unknown;
}

/**
 * 必须从父 env 删掉的变量集合。对照 Codex Desktop `buildTerminalEnv` 的做法
 * (`main-cC-d0ezP.js:61156-61172`) + 经验黑名单。
 *
 * 为什么要删:
 *   - **TERMINFO / TERMINFO_DIRS**: 父进程(dev terminal / Finder)可能指向某个
 *     非标准 termcap 目录,zsh / ncurses 应用会按它解析序列,跟 xterm.js 的处理
 *     能力不对齐,输出乱码。Codex 显式删这两个。
 *   - **TERM_PROGRAM / TERM_PROGRAM_VERSION / TERM_SESSION_ID**: macOS / Apple
 *     Terminal / iTerm / VSCode 注入的"我是什么 terminal app"标记。oh-my-zsh /
 *     P10k 看到这些会激活该 app 特有的 OSC 序列输出(iTerm shell integration、
 *     VSCode terminal integration 等),xterm.js 不解析这些 → 显示成文本残留。
 *   - **LC_TERMINAL / LC_TERMINAL_VERSION**: iTerm 二级标记(`LC_*` 走 SSH 透
 *     传也能被 detect),同理。
 *   - **ITERM_PROFILE / ITERM_SESSION_ID**: iTerm 特定。
 *   - **VSCODE_***: VSCode injected shell integration script 的入口标记,会让
 *     bashrc/zshrc 的 vscode hook 跑起来,产出 OSC 633 序列。
 *   - **COLORTERM**: 保留(`truecolor` 让 prompt 用 24-bit 色,我们 xterm.js 也支持)。
 *
 * dev 模式下父 shell 把这些都塞进了 Electron `process.env`,packaged Finder 启动
 * 时一般干净,但保险起见两种场景都剥。
 */
const ENV_KEYS_TO_STRIP: readonly string[] = [
  'TERMINFO',
  'TERMINFO_DIRS',
  'TERM_PROGRAM',
  'TERM_PROGRAM_VERSION',
  'TERM_SESSION_ID',
  'LC_TERMINAL',
  'LC_TERMINAL_VERSION',
  'ITERM_PROFILE',
  'ITERM_SESSION_ID',
  'ITERM_SHELL_INTEGRATION_INSTALLED',
  'VSCODE_INJECTION',
  'VSCODE_PID',
  'VSCODE_GIT_IPC_HANDLE',
  'VSCODE_GIT_ASKPASS_NODE',
  'VSCODE_GIT_ASKPASS_EXTRA_ARGS',
  'VSCODE_GIT_ASKPASS_MAIN',
  'VSCODE_IPC_HOOK_CLI',
  'VSCODE_NLS_CONFIG',
  'VSCODE_CWD',
  'GIT_ASKPASS', // VSCode 注入的 askpass shim,装了会导致 git 走 VSCode 弹窗
];

export interface CreateOptions<Owner extends PtyOwner = WebContents> {
  /** PTY session id，对应 RSB tab id（1:1 关系）。 */
  id: string;
  /** 工作目录；不存在或为空时主调方应自己 fallback 到 home。 */
  cwd: string;
  cols?: number;
  rows?: number;
  /** Settings 中的用户偏好（'auto' / 具体 id / null）。 */
  shellPref?: ShellId | null;
  /** 创建者生命周期；窗口或宿主 owner 销毁时释放它的全部进程。 */
  owner: Owner;
  /** 额外 env 覆盖（不强制）。会跟 process.env 浅合并。 */
  env?: Record<string, string | undefined>;
  /** Main-only launch override (for SSH); never parsed from renderer payloads. */
  launch?: ResolvedShell;
  /** Main-only remote ownership; retained across window transfers and explicit restarts. */
  remoteIdentity?: { context: string; ownerKey: string };
  /** Host command service supplies an exact, already filtered environment. */
  inheritEnv?: boolean;
  /** Omit for the existing interactive shell; args are passed without shell interpolation. */
  program?: { command: string; args: string[] };
  /** Managed jobs opt into cursor retention; ordinary UI output stays push-only. */
  retainOutput?: boolean;
}

export interface CreateResult {
  shellId: Exclude<ShellId, 'auto'> | 'program';
  shellDisplayName: string;
  pid: number;
  generation?: string;
}

export interface ExitInfo {
  code: number | null;
  signal: string | null;
}

export interface DataPayload {
  id: string;
  chunk: string;
}

export interface ExitPayload {
  id: string;
  exit: ExitInfo;
  generation?: string;
}

/** 主进程对外暴露的事件接收器。生产代码 → 走 webContents.send；测试 → 自定义收集。 */
export interface PtyEventSink<Owner extends PtyOwner = WebContents> {
  emitData: (target: Owner, payload: DataPayload) => void;
  emitExit: (target: Owner, payload: ExitPayload) => void;
}

interface OutputChunk { sequence: number; data: string }

export interface PtySnapshot extends CreateResult {
  id: string;
  generation: string;
  cwd: string;
  cols: number;
  rows: number;
  startedAt: number;
  status: 'running' | 'stopping' | 'exited';
  exit: ExitInfo | null;
}

export interface PtyOutput {
  generation: string;
  chunks: OutputChunk[];
  cursor: number;
  hasMore: boolean;
  resetRequired: boolean;
  exit: ExitInfo | null;
}

interface PtySession<Owner extends PtyOwner> {
  id: string;
  pty: IPty;
  resolved: Omit<ResolvedShell, 'id'> & { id: CreateResult['shellId'] };
  cwd: string;
  cols: number;
  rows: number;
  shellPref: ShellId | null;
  exit: ExitInfo | null;
  launch?: ResolvedShell;
  remoteIdentity?: CreateOptions['remoteIdentity'];
  owner: Owner;
  env?: CreateOptions['env'];
  inheritEnv?: boolean;
  program?: CreateOptions['program'];
  retainOutput?: boolean;
  active: boolean;
  stopping: boolean;
  generation: string;
  startedAt: number;
  output: OutputChunk[];
  outputBytes: number;
  sequence: number;
  /** 累积待发的 input；flush 完清空。 */
  pendingInput: string;
  /** flush 用的 microtask 是否已经 schedule。 */
  flushScheduled: boolean;
  /** node-pty IDisposable for data subscription；dispose 时手动解订阅。 */
  dataDisposer: { dispose(): void };
  exitDisposer: { dispose(): void };
  /** UTF-8 分块兜底：理论上 node-pty utf8 模式已经处理边界，但保留一份本地 decoder
   *  在收到不合法 surrogate 时仍能给出合理输出。 */
  decoder: StringDecoder;
}

export interface PtyManagerDeps<Owner extends PtyOwner = WebContents> {
  spawn?: PtySpawnFn;
  sink: PtyEventSink<Owner>;
  /** 仅供测试注入平台；生产代码默认使用当前 Node 平台。 */
  platform?: NodeJS.Platform;
  /**
   * owner webContents destroyed 时的接管者解析(典型:主窗 webContents)。
   * 返回一个活着的、不同于 dead owner 的 webContents 时,该 owner 的 session
   * 整体转移过去(PTY 保活,输出 sink 改推新 owner);返回 null / undefined /
   * 已销毁 / 同一个 webContents 时,回落旧行为 —— dispose 该 owner 全部 session。
   *
   * 动机:RSB 独立子窗口里的终端 re-attach 会把 owner 切到子窗口,用户收起 /
   * 合并回主窗时子窗口销毁 —— 不能因此杀掉运行中的进程(内嵌形态收起侧栏
   * 不杀,两种形态语义必须一致)。主窗销毁(app 退出)时 fallback 解析不到
   * 活 webContents,仍走 dispose,不会泄漏 PTY。
   */
  resolveFallbackOwner?: (deadOwner: Owner) => Owner | null;
}

export class PtyManager<Owner extends PtyOwner = WebContents> {
  private readonly sessions = new Map<string, PtySession<Owner>>();
  private readonly trackedOwners = new WeakSet<Owner>();
  private readonly spawnFn: PtySpawnFn;
  private readonly sink: PtyEventSink<Owner>;
  private readonly platform: NodeJS.Platform;
  private readonly resolveFallbackOwner?: (deadOwner: Owner) => Owner | null;

  constructor(deps: PtyManagerDeps<Owner>) {
    this.spawnFn = deps.spawn ?? defaultPtySpawn;
    this.sink = deps.sink;
    this.platform = deps.platform ?? process.platform;
    this.resolveFallbackOwner = deps.resolveFallbackOwner;
  }

  has(id: string): boolean {
    return this.sessions.has(id);
  }

  /** Only main-created SSH sessions have a launch override. */
  isRemote(id: string): boolean {
    return this.sessions.get(id)?.launch !== undefined;
  }

  remoteIdentity(id: string): CreateOptions['remoteIdentity'] {
    const identity = this.sessions.get(id)?.remoteIdentity;
    return identity ? { ...identity } : undefined;
  }

  disposeRemote(): void {
    for (const [id, session] of this.sessions) {
      if (!session.launch) continue;
      // Secure teardown must finish even if its renderer has disappeared. Notify
      // surviving tabs so an auth-realm change cannot leave a silent dead shell.
      this.dispose(id);
      if (!session.owner.isDestroyed()) {
        try { this.sink.emitExit(session.owner, { id, exit: session.exit ?? { code: null, signal: null }, generation: session.generation }); }
        catch { log.warn('terminal invalidation notification failed', { id }); }
      }
    }
  }

  isOwned(id: string, owner: Owner): boolean {
    return this.sessions.get(id)?.owner === owner;
  }

  ownerOf(id: string): Owner | undefined {
    return this.sessions.get(id)?.owner;
  }

  /** The same registry serves UI, Agent and plugin callers; authorization stays at their boundaries. */
  list(owner?: Owner): PtySnapshot[] {
    return [...this.sessions.values()].filter(session => owner === undefined || session.owner === owner).map(session => ({
      id: session.id, generation: session.generation, pid: session.pty.pid, cwd: session.cwd,
      shellId: session.resolved.id, shellDisplayName: session.resolved.displayName,
      cols: session.cols, rows: session.rows, startedAt: session.startedAt,
      status: session.exit ? 'exited' : session.stopping ? 'stopping' : 'running',
      exit: session.exit ? { ...session.exit } : null,
    }));
  }

  /** Non-consuming cursor: reconnecting readers cannot steal each other's output. */
  read(id: string, cursor = 0, generation?: string): PtyOutput {
    if (!Number.isSafeInteger(cursor) || cursor < 0) throw new Error('invalid terminal cursor');
    const session = this.sessions.get(id);
    if (!session) throw new Error(`terminal session not found: ${id}`);
    const oldest = session.output[0]?.sequence ?? session.sequence + 1;
    const resetRequired = (generation !== undefined && generation !== session.generation) || cursor < oldest - 1 || cursor > session.sequence;
    let next = resetRequired ? oldest - 1 : cursor;
    let bytes = 0;
    const chunks: OutputChunk[] = [];
    for (const chunk of session.output) {
      if (chunk.sequence <= next) continue;
      const size = Buffer.byteLength(chunk.data);
      if (bytes + size > READ_BYTES) break;
      chunks.push({ ...chunk }); bytes += size; next = chunk.sequence;
    }
    return { generation: session.generation, chunks, cursor: next, hasMore: next < session.sequence,
      resetRequired, exit: session.exit ? { ...session.exit } : null };
  }

  /** Request termination without discarding retained output and the eventual exit receipt. */
  stop(id: string): void {
    const session = this.sessions.get(id);
    if (!session || session.exit || session.stopping) return;
    session.stopping = true; session.pendingInput = '';
    try {
      if (this.platform === 'win32') session.pty.kill();
      else session.pty.kill('SIGKILL');
    } catch (error) { session.stopping = false; throw error; }
  }

  /**
   * 创建 PTY,或在同 id 已存在时返回现有 session 的元数据(幂等 / createOrAttach 语义)。
   *
   * 为什么幂等:
   *   RSB 切换 session 时,TabBody 卸载,但 main 端 PTY 是按 plugin.onBeforeClose 时
   *   才 dispose 的(切 session != 关 tab)。再切回同 session,TabBody 重新挂载,
   *   plugin.hydrateState 把 state.created 强制设回 false(防 app 重启后空指针),
   *   renderer 又会调 terminal.create(id) —— 同 id 已存在,这里若抛错就破坏体验。
   *
   *   codex `main-cC-d0ezP.js:60738` 的 createOrAttach 同款思路。
   *
   * 行为:
   *   - 同 id 已存在 + 仍在运行 → 返回现有 metadata, **更新 owner 到新 webContents**
   *     (renderer 重新 mount 后用新 webContents,旧 owner 可能已 destroyed);
   *     新传入的 cwd/cols/rows 忽略 —— PTY 内部状态已经走过了,xterm 之后会 resize 同步。
   *   - 同 id 已 exit：本地终端保留原来的抛错行为，需显式 restart。
   *     SSH 允许接管并补发退出状态，不 spawn，让窗口迁移后仍可显式重启。
   */
  create(opts: CreateOptions<Owner>): CreateResult {
    const existing = this.sessions.get(opts.id);
    const replaceRemote = existing?.launch && opts.launch && opts.remoteIdentity
      && (existing.cwd !== opts.cwd || !isDeepStrictEqual(existing.launch, opts.launch));
    if (existing && !replaceRemote) {
      if (existing.exit && !existing.launch) {
        throw new Error(`terminal session already exists (exited): ${opts.id}`);
      }
      // 幂等 attach:把 owner 切到当前 webContents,后续 sink.emitData 才能正确推过去。
      // 单窗口架构下基本是同一个 owner,这步主要给 dev reload (Cmd+R) 重建 webContents
      // 时兜底。
      existing.owner = opts.owner;
      this.trackOwner(opts.owner);
      if (existing.exit && !opts.owner.isDestroyed()) {
        this.sink.emitExit(opts.owner, { id: existing.id, exit: existing.exit, generation: existing.generation });
      }
      log.info('pty attached (already exists)', {
        safe: {
          id: opts.id,
          shellId: existing.resolved.id,
          shellDisplayName: existing.resolved.displayName,
          pid: existing.pty.pid,
        },
      });
      return {
        shellId: existing.resolved.id,
        shellDisplayName: existing.resolved.displayName,
        pid: existing.pty.pid,
        ...(existing.launch ? { generation: existing.generation } : {}),
      };
    }
    const session = this.spawnSession(opts);
    if (existing) this.dispose(opts.id);
    this.sessions.set(opts.id, session);
    this.trackOwner(opts.owner);
    log.info('pty created', {
      safe: {
        id: opts.id,
        shellId: session.resolved.id,
        shellDisplayName: session.resolved.displayName,
        cols: session.cols,
        rows: session.rows,
        pid: session.pty.pid,
      },
    });
    return {
      shellId: session.resolved.id,
      shellDisplayName: session.resolved.displayName,
      pid: session.pty.pid,
      ...(session.launch ? { generation: session.generation } : {}),
    };
  }

  /** xterm.js 的 onData 透传过来的用户输入。微任务级批处理。 */
  write(id: string, data: string): void {
    const session = this.sessions.get(id);
    if (!session || session.exit || session.stopping) return;
    session.pendingInput += data;
    if (session.flushScheduled) return;
    session.flushScheduled = true;
    queueMicrotask(() => this.flushPendingInput(id));
  }

  private flushPendingInput(id: string): void {
    const session = this.sessions.get(id);
    if (!session) return;
    session.flushScheduled = false;
    if (session.exit || session.stopping || session.pendingInput.length === 0) return;
    const chunk = session.pendingInput;
    session.pendingInput = '';
    try {
      session.pty.write(chunk);
    } catch (err) {
      log.warn('pty write failed', {
        safe: { id, length: chunk.length },
        sensitive: { error: err },
      });
    }
  }

  resize(id: string, cols: number, rows: number): void {
    const session = this.sessions.get(id);
    if (!session || session.exit) return;
    if (!Number.isFinite(cols) || !Number.isFinite(rows) || cols < 1 || rows < 1) return;
    if (session.cols === cols && session.rows === rows) return;
    try {
      session.pty.resize(cols, rows);
      session.cols = cols;
      session.rows = rows;
    } catch (err) {
      log.warn('pty resize failed', {
        safe: { id, cols, rows },
        sensitive: { error: err },
      });
    }
  }

  /** 真正关闭 PTY + 移出 Map。已经 exit 的也走一遍清理（idempotent）。 */
  dispose(id: string): void {
    const session = this.sessions.get(id);
    if (!session) return;
    this.sessions.delete(id);
    session.active = false;
    try {
      session.dataDisposer.dispose();
      session.exitDisposer.dispose();
    } catch {
      /* swallow */
    }
    if (!session.exit && !session.stopping) {
      try {
        session.pty.kill();
      } catch (err) {
        log.warn('pty kill failed on dispose', {
          safe: { id },
          sensitive: { error: err },
        });
      }
    }
    log.info('pty disposed', { safe: { id, alreadyExited: session.exit != null } });
  }

  /** 在已 exit 的 session 上重启；id 保留，PTY 实例替换。 */
  restart(id: string, owner: Owner): CreateResult {
    const old = this.sessions.get(id);
    if (!old) throw new Error(`terminal session not found: ${id}`);
    if (!old.exit) throw new Error(`terminal session still running: ${id}`);
    // 先 dispose 旧的（exit 后 kill 是 no-op，主要是解订阅 + 移出 Map）
    this.dispose(id);
    return this.create({
      id,
      cwd: old.cwd,
      cols: old.cols,
      rows: old.rows,
      shellPref: old.shellPref,
      launch: old.launch,
      remoteIdentity: old.remoteIdentity,
      env: old.env,
      inheritEnv: old.inheritEnv,
      program: old.program,
      retainOutput: old.retainOutput,
      owner,
    });
  }

  /** 触发某 owner 的全部 session 关闭，用于 webContents destroyed。 */
  disposeOwner(owner: Owner): void {
    for (const [id, session] of this.sessions) {
      if (session.owner === owner) this.dispose(id);
    }
  }

  /** 测试用：枚举当前 session（包含 exit 状态）。 */
  __debugListSessions(): Array<{
    id: string;
    exit: ExitInfo | null;
    shellId: string;
    shellPref: ShellId | null;
    cols: number;
    rows: number;
  }> {
    return Array.from(this.sessions.values()).map((s) => ({
      id: s.id,
      exit: s.exit,
      shellId: s.resolved.id,
      shellPref: s.shellPref,
      cols: s.cols,
      rows: s.rows,
    }));
  }

  private spawnSession(opts: CreateOptions<Owner>): PtySession<Owner> {
    const cols = opts.cols && opts.cols > 0 ? opts.cols : DEFAULT_COLS;
    const rows = opts.rows && opts.rows > 0 ? opts.rows : DEFAULT_ROWS;
    const program = opts.program ? { command: opts.program.command, args: [...opts.program.args] } : undefined;
    const resolved = opts.launch ?? (program ? { id: 'program' as const, ...program, displayName: 'Program' }
      : resolveShellForCreate(opts.shellPref ?? null));

    // 合并 env:先复制父进程环境,做平台兜底,再应用调用方显式覆盖。
    // ENV_KEYS_TO_STRIP 与 TERM 仍在下方强制执行,不允许 opts.env 改写。
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(opts.inheritEnv === false ? {} : process.env)) {
      if (typeof v === 'string') env[k] = v;
    }
    ensureMacTerminalUtf8Locale(env, this.platform);
    if (opts.env) {
      for (const [k, v] of Object.entries(opts.env)) {
        if (typeof v === 'string') env[k] = v;
        else if (v === undefined) delete env[k];
      }
    }
    // 剥掉父进程 inherit 来的 terminal app 标记 —— 让 shell 启动脚本以为自己跑
    // 在一个普通的 xterm-256color 终端里(对照 Codex `buildTerminalEnv`)。
    // 必须在 opts.env 之后做,这样调用方仍能显式塞回某个变量。
    for (const k of ENV_KEYS_TO_STRIP) delete env[k];
    env.TERM = TERMINAL_NAME;

    const spawnOpts: IPtyForkOptions | IWindowsPtyForkOptions = {
      name: TERMINAL_NAME,
      cols,
      rows,
      cwd: opts.cwd,
      env,
      // node-pty 默认 utf8，显式写出来更清楚
      encoding: 'utf8',
    };

    const pty = this.spawnFn(resolved.command, resolved.args, spawnOpts);
    const session: PtySession<Owner> = {
      id: opts.id,
      pty,
      resolved,
      cwd: opts.cwd,
      cols,
      rows,
      shellPref: opts.shellPref ?? null,
      exit: null,
      owner: opts.owner,
      launch: opts.launch,
      remoteIdentity: opts.remoteIdentity,
      env: opts.env ? { ...opts.env } : undefined,
      inheritEnv: opts.inheritEnv,
      program,
      retainOutput: opts.retainOutput,
      active: true,
      stopping: false,
      generation: opts.retainOutput || opts.launch ? randomUUID() : '',
      startedAt: Date.now(),
      output: [],
      outputBytes: 0,
      sequence: 0,
      pendingInput: '',
      flushScheduled: false,
      decoder: new StringDecoder('utf8'),
      // 占位，注册下面就替换。
      dataDisposer: { dispose() {} },
      exitDisposer: { dispose() {} },
    };

    const emitData = (chunk: string) => {
      if (!session.active) return;
      if (!session.owner.isDestroyed()) {
        this.sink.emitData(session.owner, { id: session.id, chunk });
      }
    };
    session.dataDisposer = pty.onData(opts.retainOutput ? (chunk: string) => {
      if (!session.active) return;
      // Bound both memory and frame count; split without breaking surrogate pairs.
      for (let start = 0; start < chunk.length;) {
        // Each frame also fits the settled ring, including non-ASCII output.
        let end = Math.min(chunk.length, start + 4 * 1024);
        if (end < chunk.length && /[\uD800-\uDBFF]/.test(chunk[end - 1])) end--;
        const data = chunk.slice(start, end); start = end;
        session.output.push({ sequence: ++session.sequence, data });
        session.outputBytes += Buffer.byteLength(data);
        while (session.outputBytes > OUTPUT_BYTES || session.output.length > OUTPUT_CHUNKS) {
          session.outputBytes -= Buffer.byteLength(session.output.shift()!.data);
        }
      }
      // node-pty 在 utf8 模式下已经按 UTF-8 边界切，再走 decoder 主要是对 Buffer
      // 兜底（极端情况下出现 surrogate pair 跨 chunk）。这里 chunk 是 string，
      // 直接转发即可，decoder.write 仅在某些异常路径上有意义。
      emitData(chunk);
    } : emitData);

    session.exitDisposer = pty.onExit(({ exitCode, signal }) => {
      if (!session.active) return;
      const exitInfo: ExitInfo = {
        code: typeof exitCode === 'number' ? exitCode : null,
        signal: signal != null ? String(signal) : null,
      };
      // SSH uses node-pty's zero signal for normal exit; keep local behavior intact.
      if (session.launch && signal === 0) exitInfo.signal = null;
      session.exit = exitInfo;
      if (session.retainOutput) {
        while (session.outputBytes > SETTLED_OUTPUT_BYTES) {
          session.outputBytes -= Buffer.byteLength(session.output.shift()!.data);
        }
      }
      // flush 一下残留输入（exit 后写无意义，但保持状态干净）
      session.pendingInput = '';
      log.info('pty exit', {
        safe: { id: session.id, code: exitInfo.code, signal: exitInfo.signal },
      });
      if (!session.owner.isDestroyed()) {
        this.sink.emitExit(session.owner, { id: session.id, exit: exitInfo, ...(session.launch ? { generation: session.generation } : {}) });
      }
    });

    return session;
  }

  private trackOwner(owner: Owner): void {
    if (this.trackedOwners.has(owner)) return;
    this.trackedOwners.add(owner);
    owner.once('destroyed', () => {
      this.handleOwnerDestroyed(owner);
    });
  }

  /**
   * owner destroyed 的处理:能解析到活的 fallback owner(主窗)就整体转移
   * session(PTY 保活,sink 改推 fallback),否则 dispose(app 退出 / 主窗没了)。
   */
  private handleOwnerDestroyed(owner: Owner): void {
    const fallback = this.resolveFallbackOwner?.(owner) ?? null;
    if (!fallback || fallback === owner || fallback.isDestroyed()) {
      this.disposeOwner(owner);
      return;
    }
    let transferred = 0;
    for (const session of this.sessions.values()) {
      if (session.owner !== owner) continue;
      session.owner = fallback;
      transferred += 1;
    }
    if (transferred > 0) {
      this.trackOwner(fallback);
      log.info('pty sessions transferred to fallback owner on webContents destroy', {
        safe: { count: transferred },
      });
    }
  }
}

/**
 * macOS Finder/Dock 启动的 GUI 进程可能继承到空/C locale。zsh 的行编辑器
 * 需要 UTF-8 的 LC_CTYPE 才能正确识别中文等多字节输入；只设置 LANG 不够，
 * 因为非空 LC_CTYPE 会覆盖 LANG。非空 LC_ALL 通常表示用户主动指定，保留其
 * 语义；调用方通过 opts.env 传入的显式覆盖也在本函数之后生效。
 */
function ensureMacTerminalUtf8Locale(
  env: Record<string, string>,
  platform: NodeJS.Platform,
): void {
  if (platform !== 'darwin' || env.LC_ALL?.trim()) return;

  const charLocale = env.LC_CTYPE?.trim() || env.LANG?.trim() || 'C';
  const normalized = charLocale.toUpperCase();
  if (normalized !== 'C' && normalized !== 'POSIX') return;

  env.LC_CTYPE = 'UTF-8';
}
