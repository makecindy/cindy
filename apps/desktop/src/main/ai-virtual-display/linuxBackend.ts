import { app } from 'electron';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  AiVirtualDisplayInfo,
  AiVirtualDisplayRouteResult,
} from '@cindy/device-link';
import { isAiVirtualDisplayErrorCode } from '@cindy/device-link';
import {
  AiVirtualDisplayError,
  type AiVirtualDisplayBackend,
  type AiVirtualDisplayCreateOptions,
  type AiVirtualDisplayLaunchEnv,
  type AiVirtualDisplayProbe,
  type AiVirtualDisplayRouteWindowOptions,
} from './types';
import { HelperRpcClient, type HelperRpcProcess } from './helperRpc';
import { encodeXauthorityRecords, isX11SocketOwnedByPid } from './x11WindowProbe';

export const LINUX_DEPENDENCY_MISSING_REASON =
  'No Linux virtual display backend found. Install Xvfb (e.g. `sudo apt install xvfb` or `xorg-server-xvfb`) or run inside a Hyprland session with `hyprctl` and `python3`.';

export type LinuxHelperProcess = HelperRpcProcess;

export interface XvfbParentDeathGuardianHandle {
  disarm: () => void;
}

export interface XvfbParentDeathGuardianParams {
  pid: number;
  authDir: string;
  socketPath: string;
  lockPath: string;
  env: NodeJS.ProcessEnv;
}

export interface LinuxAiVirtualDisplayDeps {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  isPackaged?: boolean;
  appPath?: () => string;
  resourcesPath?: () => string;
  findExecutable?: (name: string) => Promise<string | null>;
  isReadable?: (filePath: string) => Promise<boolean>;
  exists?: (filePath: string) => Promise<boolean>;
  mkdtemp?: (prefix: string) => Promise<string>;
  rm?: (target: string) => Promise<void>;
  readFile?: (target: string) => Promise<string>;
  writeFile?: (target: string, data: string | Buffer, mode: number) => Promise<void>;
  spawnProcess?: (file: string, args: string[], options?: { env?: NodeJS.ProcessEnv }) => LinuxHelperProcess;
  spawnXvfbGuardian?: (params: XvfbParentDeathGuardianParams) => Promise<XvfbParentDeathGuardianHandle | null>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  randomHex?: (bytes: number) => string;
  hostname?: () => string;
  helperReplyTimeoutMs?: number;
  verifyXvfbSocketOwner?: (params: {
    pid: number;
    socketPath: string;
    lockPath: string;
  }) => Promise<boolean>;
  x11SocketDir?: string;
  x11LockDir?: string;
}

const XVFB_DISPLAY_MIN = 99;
const XVFB_DISPLAY_MAX = 199;
const XVFB_READY_ATTEMPTS = 40;
const XVFB_READY_INTERVAL_MS = 50;
const HELPER_REPLY_TIMEOUT_MS = 8_000;
const XVFB_PARENT_DEATH_GUARDIAN_SCRIPT = [
  'child_pid="$1"',
  'start_time="$2"',
  'auth_dir="$3"',
  'socket_path="$4"',
  'lock_path="$5"',
  'read_start_time() {',
  '  [ -r "/proc/$1/stat" ] || return 1',
  '  stat_line=$(cat "/proc/$1/stat" 2>/dev/null) || return 1',
  '  rest=${stat_line##*") "}',
  '  set -- $rest',
  '  shift 19 2>/dev/null || return 1',
  '  printf "%s" "$1"',
  '}',
  'disarmed=0',
  'while IFS= read -r line; do',
  '  if [ "$line" = "disarm" ]; then',
  '    disarmed=1',
  '    break',
  '  fi',
  'done',
  'if [ "$disarmed" = "1" ]; then',
  '  exit 0',
  'fi',
  'if [ -n "$start_time" ]; then',
  '  cur=$(read_start_time "$child_pid" || true)',
  '  if [ "$cur" = "$start_time" ]; then',
  '    kill -TERM "$child_pid" 2>/dev/null || true',
  '    i=0',
  '    while [ "$i" -lt 30 ]; do',
  '      cur=$(read_start_time "$child_pid" || true)',
  '      [ "$cur" = "$start_time" ] || break',
  '      sleep 0.05 2>/dev/null || sleep 1',
  '      i=$((i + 1))',
  '    done',
  '    cur=$(read_start_time "$child_pid" || true)',
  '    if [ "$cur" = "$start_time" ]; then',
  '      kill -KILL "$child_pid" 2>/dev/null || true',
  '    fi',
  '  fi',
  'fi',
  'if [ -n "$lock_path" ] && [ -f "$lock_path" ]; then',
  '  lock_pid=$(tr -dc "0-9" < "$lock_path" 2>/dev/null || true)',
  '  if [ "$lock_pid" = "$child_pid" ]; then',
  '    rm -f -- "$lock_path" "$socket_path" 2>/dev/null || true',
  '  fi',
  'fi',
  'if [ -n "$auth_dir" ] && [ -d "$auth_dir" ]; then',
  '  rm -rf -- "$auth_dir" 2>/dev/null || true',
  'fi',
].join('\n');

async function readLinuxProcStartTime(pid: number): Promise<string | null> {
  if (process.platform !== 'linux') return null;
  try {
    const raw = await fs.readFile(`/proc/${pid}/stat`, 'utf8');
    const closeIdx = raw.lastIndexOf(')');
    if (closeIdx < 0) return null;
    const fields = raw.slice(closeIdx + 2).trim().split(/\s+/);
    const startTime = fields[19];
    return startTime && /^\d+$/.test(startTime) ? startTime : null;
  } catch {
    return null;
  }
}

async function defaultSpawnXvfbGuardian(
  params: XvfbParentDeathGuardianParams,
): Promise<XvfbParentDeathGuardianHandle | null> {
  if (process.platform !== 'linux') return null;
  const startTime = await readLinuxProcStartTime(params.pid);
  if (!startTime) return null;
  const shBin = await defaultFindExecutable('sh', params.env);
  if (!shBin) return null;
  const guardian = spawn(
    shBin,
    [
      '-c',
      XVFB_PARENT_DEATH_GUARDIAN_SCRIPT,
      'cindy-xvfb-guardian',
      String(params.pid),
      startTime,
      params.authDir,
      params.socketPath,
      params.lockPath,
    ],
    {
      env: params.env,
      stdio: ['pipe', 'ignore', 'ignore'],
      detached: true,
    },
  );
  guardian.on('error', () => undefined);
  guardian.stdin?.on('error', () => undefined);
  guardian.unref();
  let disarmed = false;
  return {
    disarm: () => {
      if (disarmed) return;
      disarmed = true;
      try {
        if (guardian.stdin && !guardian.stdin.destroyed) {
          guardian.stdin.end('disarm\n');
          return;
        }
      } catch {
      }
      try {
        guardian.kill('SIGTERM');
      } catch {
      }
    },
  };
}

async function defaultFindExecutable(name: string, env: NodeJS.ProcessEnv): Promise<string | null> {
  const standardDirs = ['/usr/bin', '/usr/local/bin', '/bin'];
  const pathDirs = (env.PATH ?? '').split(path.delimiter).filter(Boolean);
  const dirs = [...new Set([...standardDirs, ...pathDirs])];
  for (const dir of dirs) {
    const candidate = path.join(dir, name);
    try {
      await fs.access(candidate, fsConstants.X_OK);
      return candidate;
    } catch {
    }
  }
  return null;
}

export class LinuxAiVirtualDisplayBackend implements AiVirtualDisplayBackend {
  readonly platform = 'linux' as const;

  private readonly deps: Required<LinuxAiVirtualDisplayDeps>;
  private activeMode: 'hyprland' | 'xvfb' | null = null;
  private child: LinuxHelperProcess | null = null;
  private helperRpc: HelperRpcClient | null = null;
  private activeDisplay: AiVirtualDisplayInfo | null = null;
  private authDir: string | null = null;
  private authFile: string | null = null;
  private peerCredPythonPath: string | null = null;
  private xvfbGuardian: XvfbParentDeathGuardianHandle | null = null;
  private xvfbArtifacts: { pid: number; socketPath: string; lockPath: string } | null = null;
  private closing = false;

  constructor(deps: LinuxAiVirtualDisplayDeps = {}) {
    const env = deps.env ?? process.env;
    this.deps = {
      platform: deps.platform ?? process.platform,
      env,
      isPackaged: deps.isPackaged ?? app?.isPackaged ?? false,
      appPath: deps.appPath ?? (() => app?.getAppPath?.() ?? process.cwd()),
      resourcesPath: deps.resourcesPath ?? (() => process.resourcesPath ?? ''),
      findExecutable: deps.findExecutable ?? ((name) => defaultFindExecutable(name, env)),
      isReadable:
        deps.isReadable ??
        (async (filePath) => {
          try {
            await fs.access(filePath, fsConstants.R_OK);
            return true;
          } catch {
            return false;
          }
        }),
      exists:
        deps.exists ??
        (async (filePath) => {
          try {
            await fs.access(filePath);
            return true;
          } catch {
            return false;
          }
        }),
      mkdtemp: deps.mkdtemp ?? ((prefix) => fs.mkdtemp(prefix)),
      rm: deps.rm ?? ((target) => fs.rm(target, { recursive: true, force: true })),
      readFile: deps.readFile ?? ((target) => fs.readFile(target, 'utf8')),
      writeFile: deps.writeFile ?? ((target, data, mode) => fs.writeFile(target, data, { mode })),
      spawnProcess:
        deps.spawnProcess ??
        ((file, args, options) =>
          spawn(file, args, { stdio: 'pipe', env: options?.env }) as ChildProcessWithoutNullStreams),
      spawnXvfbGuardian:
        deps.spawnXvfbGuardian ??
        (deps.spawnProcess ? (async () => null) : defaultSpawnXvfbGuardian),
      now: deps.now ?? (() => Date.now()),
      sleep: deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
      randomHex: deps.randomHex ?? ((bytes) => randomBytes(bytes).toString('hex')),
      hostname: deps.hostname ?? (() => os.hostname()),
      helperReplyTimeoutMs: deps.helperReplyTimeoutMs ?? HELPER_REPLY_TIMEOUT_MS,
      verifyXvfbSocketOwner: deps.verifyXvfbSocketOwner ?? isX11SocketOwnedByPid,
      x11SocketDir: deps.x11SocketDir ?? '/tmp/.X11-unix',
      x11LockDir: deps.x11LockDir ?? '/tmp',
    };
  }

  private hyprlandScriptPath(): string {
    return this.deps.isPackaged
      ? path.join(this.deps.resourcesPath(), 'tools', 'remote-desktop', 'linux-ai-virtual-display.py')
      : path.join(this.deps.appPath(), 'native', 'remote-desktop', 'linux-ai-virtual-display.py');
  }

  getActiveDisplay(): AiVirtualDisplayInfo | null {
    return this.activeDisplay
      ? { ...this.activeDisplay, geometry: { ...this.activeDisplay.geometry } }
      : null;
  }

  getActiveXauthorityPath(): string | null {
    return this.authFile;
  }

  getLaunchDisplayEnv(): AiVirtualDisplayLaunchEnv | null {
    if (this.closing || this.activeMode !== 'xvfb') return null;
    const expectedChild = this.child;
    const display = this.activeDisplay?.x11Display;
    const xauthority = this.authFile;
    if (!expectedChild || !display || !xauthority) return null;
    const serverPid =
      typeof expectedChild.pid === 'number' && Number.isSafeInteger(expectedChild.pid) && expectedChild.pid > 0
        ? expectedChild.pid
        : undefined;
    if (serverPid === undefined) return null;
    const displayMatch = /^:(\d+)$/.exec(display);
    const displayNum = displayMatch?.[1];
    const socketPath = displayNum ? path.join(this.deps.x11SocketDir, `X${displayNum}`) : null;
    const lockPath = displayNum ? path.join(this.deps.x11LockDir, `.X${displayNum}-lock`) : null;
    return {
      DISPLAY: display,
      XAUTHORITY: xauthority,
      serverPid,
      ...(this.peerCredPythonPath ? { peerCredPythonPath: this.peerCredPythonPath } : {}),
      verify: async () => {
        if (
          this.closing ||
          this.activeMode !== 'xvfb' ||
          this.child !== expectedChild ||
          this.activeDisplay?.x11Display !== display ||
          this.authFile !== xauthority ||
          !socketPath ||
          !lockPath
        ) {
          return false;
        }
        const [authPresent, socketOwned] = await Promise.all([
          this.deps.exists(xauthority).catch(() => false),
          this.deps.verifyXvfbSocketOwner({ pid: serverPid, socketPath, lockPath }).catch(() => false),
        ]);
        if (!authPresent || !socketOwned) return false;
        return (
          !this.closing &&
          this.activeMode === 'xvfb' &&
          this.child === expectedChild &&
          this.activeDisplay?.x11Display === display &&
          this.authFile === xauthority
        );
      },
    };
  }

  private async detectBackend(): Promise<
    | { kind: 'hyprland'; python: string; script: string }
    | { kind: 'xvfb'; xvfb: string; python: string | null; hasPeerCredVerifier: boolean }
    | null
  > {
    if (this.deps.platform !== 'linux') return null;

    if (this.deps.env.HYPRLAND_INSTANCE_SIGNATURE) {
      const [hyprctl, python] = await Promise.all([
        this.deps.findExecutable('hyprctl'),
        this.deps.findExecutable('python3'),
      ]);
      const script = this.hyprlandScriptPath();
      if (hyprctl && python && (await this.deps.isReadable(script))) {
        return { kind: 'hyprland', python, script };
      }
    }

    const [xvfb, python] = await Promise.all([
      this.deps.findExecutable('Xvfb'),
      this.deps.findExecutable('python3'),
    ]);
    if (xvfb) {
      return { kind: 'xvfb', xvfb, python, hasPeerCredVerifier: Boolean(python) };
    }

    return null;
  }

  async probe(): Promise<AiVirtualDisplayProbe> {
    if (this.deps.platform !== 'linux') {
      return {
        supported: false,
        platform: 'other',
        backend: 'unsupported',
        unsupportedCode: 'VIRTUAL_DISPLAY_UNSUPPORTED_PLATFORM',
        unsupportedReason: 'Linux virtual display backend only runs on Linux.',
        capabilities: {
          create: false,
          routeWindow: false,
          routeBrowser: false,
          remoteDesktopView: false,
          nonFocusStealing: false,
        },
      };
    }

    const detected = await this.detectBackend();
    if (!detected) {
      return {
        supported: false,
        platform: 'linux',
        backend: 'unsupported',
        unsupportedCode: 'VIRTUAL_DISPLAY_DEPENDENCY_MISSING',
        unsupportedReason: LINUX_DEPENDENCY_MISSING_REASON,
        capabilities: {
          create: false,
          routeWindow: false,
          routeBrowser: false,
          remoteDesktopView: false,
          nonFocusStealing: false,
        },
      };
    }

    if (detected.kind === 'hyprland') {
      return {
        supported: true,
        platform: 'linux',
        backend: 'linux-hyprland-headless',
        capabilities: {
          create: true,
          routeWindow: true,
          routeBrowser: true,
          remoteDesktopView: true,
          nonFocusStealing: true,
        },
      };
    }

    return {
      supported: true,
      platform: 'linux',
      backend: 'linux-xvfb',
      ...(detected.hasPeerCredVerifier
        ? {}
        : {
            unsupportedReason:
              'Xvfb is available for creating an isolated display, but verified browser routing requires python3 (for SO_PEERCRED X11 socket peer verification). Install python3 to enable verified browser routing.',
          }),
      capabilities: {
        create: true,
        routeWindow: false,
        routeBrowser: detected.hasPeerCredVerifier,
        remoteDesktopView: false,
        nonFocusStealing: true,
      },
    };
  }

  async create(
    options: AiVirtualDisplayCreateOptions,
    onUnexpectedExit: () => void,
    assertAuthorized?: () => void,
  ): Promise<AiVirtualDisplayInfo> {
    assertAuthorized?.();
    if (this.activeDisplay && this.child) {
      return this.getActiveDisplay()!;
    }
    const detected = await this.detectBackend();
    assertAuthorized?.();
    if (!detected) {
      throw new AiVirtualDisplayError(
        'VIRTUAL_DISPLAY_DEPENDENCY_MISSING',
        LINUX_DEPENDENCY_MISSING_REASON,
      );
    }
    if (detected.kind === 'hyprland') {
      return this.createHyprland(
        detected.python,
        detected.script,
        options,
        onUnexpectedExit,
        assertAuthorized,
      );
    }
    return this.createXvfb(
      detected.xvfb,
      detected.python,
      options,
      onUnexpectedExit,
      assertAuthorized,
    );
  }

  private async createHyprland(
    python: string,
    script: string,
    options: AiVirtualDisplayCreateOptions,
    onUnexpectedExit: () => void,
    assertAuthorized?: () => void,
  ): Promise<AiVirtualDisplayInfo> {
    assertAuthorized?.();
    const child = this.deps.spawnProcess(python, ['-I', '-u', script], { env: this.deps.env });
    const rpc = new HelperRpcClient(
      child,
      'Linux Hyprland AI virtual display helper',
      this.deps.helperReplyTimeoutMs,
    );
    this.closing = false;
    this.child = child;
    this.helperRpc = rpc;
    this.activeMode = 'hyprland';
    child.stderr?.resume();

    let exitedEarly = false;
    const handleExit = () => {
      exitedEarly = true;
      const wasActive = this.child === child;
      if (wasActive) {
        this.child = null;
        this.helperRpc = null;
        this.activeDisplay = null;
        this.activeMode = null;
      }
      rpc.dispose();
      if (!this.closing && wasActive) onUnexpectedExit();
    };
    child.on('error', handleExit);
    child.on('exit', handleExit);
    child.stdin.on('error', handleExit);

    try {
      const reply = await rpc.send(
        {
          op: 'create',
          width: options.width,
          height: options.height,
        },
        assertAuthorized,
      );
      assertAuthorized?.();
      if (exitedEarly || this.closing || this.child !== child || this.helperRpc !== rpc) {
        throw new AiVirtualDisplayError(
          'VIRTUAL_DISPLAY_UNAVAILABLE',
          'Hyprland virtual display helper exited before becoming active.',
        );
      }
      if (reply.ok !== true || typeof reply.id !== 'string' || !reply.id.startsWith('hyprland:')) {
        throw new AiVirtualDisplayError(
          'VIRTUAL_DISPLAY_UNAVAILABLE',
          'Failed to create Hyprland headless display.',
        );
      }
      const info: AiVirtualDisplayInfo = {
        displayId: reply.id,
        label: options.label,
        backend: 'linux-hyprland-headless',
        geometry: {
          x: typeof reply.x === 'number' ? reply.x : 0,
          y: typeof reply.y === 'number' ? reply.y : 0,
          width: typeof reply.width === 'number' ? reply.width : options.width,
          height: typeof reply.height === 'number' ? reply.height : options.height,
          scaleFactor: typeof reply.scaleFactor === 'number' && reply.scaleFactor > 0 ? reply.scaleFactor : 1,
        },
        createdAt: this.deps.now(),
        remoteDesktopDisplayId: reply.id,
      };
      assertAuthorized?.();
      if (exitedEarly || this.closing || this.child !== child || this.helperRpc !== rpc) {
        throw new AiVirtualDisplayError(
          'VIRTUAL_DISPLAY_UNAVAILABLE',
          'Hyprland virtual display helper exited before becoming active.',
        );
      }
      this.activeDisplay = info;
      return this.getActiveDisplay()!;
    } catch (error) {
      await this.destroy();
      throw error;
    }
  }

  private async allocateFreeX11DisplayNumber(): Promise<number> {
    for (let num = XVFB_DISPLAY_MIN; num <= XVFB_DISPLAY_MAX; num++) {
      const socketPath = path.join(this.deps.x11SocketDir, `X${num}`);
      const lockPath = path.join(this.deps.x11LockDir, `.X${num}-lock`);
      const [hasSocket, hasLock] = await Promise.all([
        this.deps.exists(socketPath),
        this.deps.exists(lockPath),
      ]);
      if (!hasSocket && !hasLock) return num;
    }
    throw new AiVirtualDisplayError(
      'VIRTUAL_DISPLAY_UNAVAILABLE',
      'No free X11 display numbers available in range :99-:199 for Xvfb.',
    );
  }

  private async createXvfb(
    xvfbBin: string,
    peerCredPythonPath: string | null,
    options: AiVirtualDisplayCreateOptions,
    onUnexpectedExit: () => void,
    assertAuthorized?: () => void,
  ): Promise<AiVirtualDisplayInfo> {
    assertAuthorized?.();
    const displayNum = await this.allocateFreeX11DisplayNumber();
    assertAuthorized?.();
    const displayStr = `:${displayNum}`;
    const socketPath = path.join(this.deps.x11SocketDir, `X${displayNum}`);
    const lockPath = path.join(this.deps.x11LockDir, `.X${displayNum}-lock`);

    let authDir: string | null = null;
    let authFile: string | null = null;
    try {
      authDir = await this.deps.mkdtemp(path.join(os.tmpdir(), 'cindy-xvfb-'));
      authFile = path.join(authDir, 'Xauthority');
      const cookieHex = this.deps.randomHex(16);
      if (!/^[0-9a-fA-F]{32}$/.test(cookieHex)) {
        throw new Error('Invalid Xauthority cookie');
      }
      const authData = encodeXauthorityRecords(
        String(displayNum),
        Buffer.from(cookieHex, 'hex'),
        this.deps.hostname(),
      );
      await this.deps.writeFile(authFile, authData, 0o600);
    } catch {
      if (authDir) await this.deps.rm(authDir).catch(() => undefined);
      throw new AiVirtualDisplayError(
        'VIRTUAL_DISPLAY_UNAVAILABLE',
        `Failed to create Xauthority cookie for Xvfb display ${displayStr}. Refusing to start an unauthenticated X11 display.`,
      );
    }

    try {
      assertAuthorized?.();
    } catch (error) {
      if (authDir) await this.deps.rm(authDir).catch(() => undefined);
      throw error;
    }

    const args = [
      displayStr,
      '-screen',
      '0',
      `${options.width}x${options.height}x24`,
      '-nolisten',
      'tcp',
      '-noreset',
      '-auth',
      authFile,
    ];

    const child = this.deps.spawnProcess(xvfbBin, args, { env: this.deps.env });
    this.closing = false;
    this.child = child;
    this.activeMode = 'xvfb';
    this.authDir = authDir;
    this.authFile = authFile;
    this.peerCredPythonPath = peerCredPythonPath;
    child.stderr?.resume();

    let exitedEarly = false;
    const handleExit = () => {
      exitedEarly = true;
      const wasActive = this.child === child;
      const dirToClean = wasActive ? this.authDir : null;
      const artifactsToClean = wasActive ? this.xvfbArtifacts : null;
      const guardianToDisarm = wasActive ? this.xvfbGuardian : null;
      if (wasActive) {
        this.child = null;
        this.activeDisplay = null;
        this.activeMode = null;
        this.authDir = null;
        this.authFile = null;
        this.peerCredPythonPath = null;
        this.xvfbGuardian = null;
        this.xvfbArtifacts = null;
      }
      if (artifactsToClean || dirToClean) {
        const cleanups: Promise<unknown>[] = [];
        if (dirToClean) {
          cleanups.push(this.deps.rm(dirToClean).catch(() => undefined));
        }
        if (artifactsToClean) {
          cleanups.push(this.cleanupOwnedXvfbArtifacts(artifactsToClean));
        }
        void Promise.all(cleanups).finally(() => {
          guardianToDisarm?.disarm();
        });
      } else {
        guardianToDisarm?.disarm();
      }
      if (!this.closing && wasActive) onUnexpectedExit();
    };
    child.on('error', handleExit);
    child.on('exit', handleExit);

    try {
      const childPid = child.pid;
      if (typeof childPid !== 'number' || !Number.isSafeInteger(childPid) || childPid <= 0) {
        throw new AiVirtualDisplayError(
          'VIRTUAL_DISPLAY_UNAVAILABLE',
          `Xvfb failed to start with a valid process ID on ${displayStr}.`,
        );
      }
      this.xvfbArtifacts = { pid: childPid, socketPath, lockPath };

      const guardian = await this.deps
        .spawnXvfbGuardian({
          pid: childPid,
          authDir,
          socketPath,
          lockPath,
          env: this.deps.env,
        })
        .catch(() => null);
      if (guardian) {
        if (exitedEarly || this.closing || this.child !== child) {
          guardian.disarm();
        } else {
          this.xvfbGuardian = guardian;
        }
      }

      let ready = false;
      for (let i = 0; i < XVFB_READY_ATTEMPTS; i++) {
        assertAuthorized?.();
        if (exitedEarly || this.closing || this.child !== child) {
          throw new AiVirtualDisplayError(
            'VIRTUAL_DISPLAY_UNAVAILABLE',
            `Xvfb failed to start on ${displayStr}.`,
          );
        }
        if (
          (await this.deps.exists(socketPath)) &&
          (await this.deps.verifyXvfbSocketOwner({ pid: childPid, socketPath, lockPath }))
        ) {
          ready = true;
          break;
        }
        await this.deps.sleep(XVFB_READY_INTERVAL_MS);
      }
      assertAuthorized?.();
      const finalOwnerOk =
        ready &&
        !exitedEarly &&
        !this.closing &&
        this.child === child &&
        this.authFile === authFile &&
        (await this.deps.verifyXvfbSocketOwner({ pid: childPid, socketPath, lockPath }));
      assertAuthorized?.();
      if (
        !finalOwnerOk ||
        exitedEarly ||
        this.closing ||
        this.child !== child ||
        this.authFile !== authFile
      ) {
        throw new AiVirtualDisplayError(
          'VIRTUAL_DISPLAY_UNAVAILABLE',
          `Timed out waiting for Xvfb process ${childPid} to own ${socketPath}.`,
        );
      }

      const info: AiVirtualDisplayInfo = {
        displayId: `xvfb:${displayStr}`,
        label: options.label,
        backend: 'linux-xvfb',
        geometry: {
          x: 0,
          y: 0,
          width: options.width,
          height: options.height,
          scaleFactor: 1,
        },
        createdAt: this.deps.now(),
        x11Display: displayStr,
      };
      assertAuthorized?.();
      if (exitedEarly || this.closing || this.child !== child || this.authFile !== authFile) {
        throw new AiVirtualDisplayError(
          'VIRTUAL_DISPLAY_UNAVAILABLE',
          `Xvfb process ${childPid} exited before becoming active on ${displayStr}.`,
        );
      }
      this.activeDisplay = info;
      return this.getActiveDisplay()!;
    } catch (error) {
      await this.destroy();
      throw error;
    }
  }

  async routeWindow(
    options: AiVirtualDisplayRouteWindowOptions,
    assertAuthorized?: () => void,
  ): Promise<AiVirtualDisplayRouteResult> {
    assertAuthorized?.();
    const active = this.activeDisplay;
    if (!active || !this.child) {
      throw new AiVirtualDisplayError(
        'VIRTUAL_DISPLAY_NOT_ACTIVE',
        'Start the AI virtual display before moving a window onto it.',
      );
    }
    if (this.activeMode === 'hyprland') {
      const rpc = this.helperRpc;
      if (!rpc) {
        throw new AiVirtualDisplayError(
          'VIRTUAL_DISPLAY_NOT_ACTIVE',
          'Start the AI virtual display before moving a window onto it.',
        );
      }
      const reply = await rpc.send(
        {
          op: 'move-window',
          ...(options.pid ? { pid: options.pid } : {}),
          ...(options.windowId ? { windowId: options.windowId } : {}),
          ...(options.title ? { title: options.title } : {}),
        },
        assertAuthorized,
      );
      if (reply.ok !== true) {
        const code = isAiVirtualDisplayErrorCode(reply.error)
          ? reply.error
          : 'VIRTUAL_DISPLAY_ROUTE_FAILED';
        throw new AiVirtualDisplayError(
          code,
          code === 'VIRTUAL_DISPLAY_WINDOW_NOT_FOUND'
            ? 'Could not find a matching Hyprland window.'
            : 'Failed to move window silently onto the Hyprland AI virtual display.',
        );
      }
      return {
        moved: true,
        target: 'window',
        displayId: active.displayId,
        focusPreserved: true,
      };
    }

    throw new AiVirtualDisplayError(
      'VIRTUAL_DISPLAY_ROUTE_FAILED',
      `Xvfb runs an isolated X11 server (${active.x11Display}). Launch target apps or Browser Use with DISPLAY=${active.x11Display} instead of moving an already-open physical-screen window.`,
    );
  }

  private async cleanupOwnedXvfbArtifacts(
    artifacts: { pid: number; socketPath: string; lockPath: string } | null,
  ): Promise<void> {
    if (!artifacts) return;
    try {
      const raw = await this.deps.readFile(artifacts.lockPath);
      const lockPid = raw.replace(/\D+/g, '');
      if (lockPid !== String(artifacts.pid)) return;
      await this.deps.rm(artifacts.lockPath).catch(() => undefined);
      await this.deps.rm(artifacts.socketPath).catch(() => undefined);
    } catch {
    }
  }

  async destroy(): Promise<void> {
    const child = this.child;
    const rpc = this.helperRpc;
    const mode = this.activeMode;
    const authDir = this.authDir;
    const guardian = this.xvfbGuardian;
    const artifacts = this.xvfbArtifacts;
    this.closing = true;
    this.child = null;
    this.helperRpc = null;
    this.activeDisplay = null;
    this.activeMode = null;
    this.authDir = null;
    this.authFile = null;
    this.peerCredPythonPath = null;
    this.xvfbGuardian = null;
    this.xvfbArtifacts = null;
    rpc?.dispose();

    let childExited = !child;
    if (child) {
      await new Promise<void>((resolve) => {
        let doneFlag = false;
        const done = (exited: boolean) => {
          if (doneFlag) return;
          doneFlag = true;
          if (exited) childExited = true;
          clearTimeout(killTimer);
          clearTimeout(exitTimer);
          resolve();
        };
        if (child.exitCode != null || child.signalCode != null) {
          childExited = true;
          resolve();
          return;
        }
        child.once('exit', () => done(true));
        child.once('error', () => done(true));
        try {
          if (mode === 'hyprland') {
            child.stdin.end();
          } else {
            child.kill('SIGTERM');
          }
        } catch {
          done(true);
          return;
        }
        const killTimer = setTimeout(() => {
          try {
            child.kill(mode === 'hyprland' ? 'SIGTERM' : 'SIGKILL');
          } catch {
            done(true);
          }
        }, 1500);
        killTimer.unref();
        const exitTimer = setTimeout(() => done(false), 3000);
        exitTimer.unref();
      });
    }

    if (artifacts && childExited) {
      await this.cleanupOwnedXvfbArtifacts(artifacts);
    }

    if (authDir) {
      await this.deps.rm(authDir).catch(() => undefined);
    }

    guardian?.disarm();
  }
}
