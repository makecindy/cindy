import { spawn } from 'node:child_process';
import { app, BrowserWindow, webContents } from 'electron';
import { parseGoalCommand } from '@cindy/maker-shared/goal-command';
import { BRAND_NAME } from '@cindy/maker-shared/branding';
import { MAKER_PUSH } from '../maker-ipc/channels.js';
import { createLogger } from '../logger.js';
import { t } from '../i18n.desktop.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { isTrustedAppRendererWindow } from '../security/trustedAppRenderer.js';
import { createMakeDoctorCommand } from '../cindy-make/doctorCommand.js';
import { createMakeToolchainEnvironment } from '../cindy-make/toolchainEnvironment.js';
import { prepareCindyMakeEnvironment } from '../cindy-make/prepare.js';
import { searchCindyUpstream } from '../cindy-make/upstreamQuery.js';
import { resolveMakeRuntime } from '../cindy-make/runtimeVersion.js';
import { makeToolRoot } from '../cindy-make/toolInstaller.js';
import { makeSourceRoot, prepareCindySource } from '../cindy-make/sourcePreparation.js';
import type { MakeDoctorReport } from '../../shared/cindyMakeDoctor.js';
import type { GoalController } from '../goal-host/controller.js';
import type { LearnController } from '../learn-host/controller.js';
import type { DesktopCommandContext, DesktopCommandRegistry } from './registry.js';
import { helpCommand, jumpSessionCommand } from './windowBuiltins.js';

const log = createLogger('desktop-commands');

export interface DesktopCommandTriggeredPayload {
  command:
    | 'help'
    | 'clear'
    | 'cmd'
    | 'issue'
    | 'review'
    | 'side'
    | 'jump-session'
    | 'goal'
    | 'workflows'
    | 'learn'
    | 'cindy-make-doctor'
    | 'cindy-make';
  doctorReport?: MakeDoctorReport;
  sessionId?: string;
  workingDir?: string;
  args?: string;
  result?: CmdExecutionResult;
  error?: string;
  goalAction?: 'set' | 'cleared' | 'open-dialog';
  learnRunId?: string;
}

export interface CmdExecutionResult {
  cmdLine: string;
  cwd: string;
  exitCode: number;
  stdout: string;
  stderr: string;
  elapsedMs: number;
  timedOut: boolean;
  spawnError?: string;
}

function broadcastDesktopCommand(payload: DesktopCommandTriggeredPayload): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    try {
      win.webContents.send(MAKER_PUSH.DESKTOP_COMMAND_TRIGGERED, payload);
    } catch {
    }
  }
}

function sendDesktopCommandToSender(
  ctx: DesktopCommandContext,
  payload: DesktopCommandTriggeredPayload,
): void {
  const target =
    typeof ctx.senderWebContentsId === 'number'
      ? webContents.fromId(ctx.senderWebContentsId)
      : undefined;
  if (target && !target.isDestroyed()) {
    target.send(MAKER_PUSH.DESKTOP_COMMAND_TRIGGERED, payload);
    return;
  }
  broadcastDesktopCommand(payload);
}

function buildPayload(
  command: DesktopCommandTriggeredPayload['command'],
  ctx: DesktopCommandContext,
): DesktopCommandTriggeredPayload {
  return {
    command,
    ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
    ...(ctx.workingDir ? { workingDir: ctx.workingDir } : {}),
    ...(ctx.args ? { args: ctx.args } : {}),
  };
}

const CMD_TIMEOUT_MS = 30_000;
const CMD_KILL_GRACE_MS = 5_000;
const MAX_OUTPUT_BYTES = 64 * 1024;

interface RunCmdOptions {
  cmdLine: string;
  cwd: string;
}

function wrapCmdLineForPlatform(cmdLine: string): string {
  if (process.platform === 'win32') {
    return `chcp 65001 >nul && ${cmdLine}`;
  }
  return cmdLine;
}

function decodeOutputBuffer(buf: Buffer): string {
  if (process.platform !== 'win32') {
    return buf.toString('utf8');
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    try {
      return new TextDecoder('gb18030', { fatal: false }).decode(buf);
    } catch {
      return buf.toString('utf8');
    }
  }
}

export async function runShellCommand(opts: RunCmdOptions): Promise<CmdExecutionResult> {
  const { cmdLine, cwd } = opts;
  const startedAt = Date.now();
  const wrappedCmdLine = wrapCmdLineForPlatform(cmdLine);

  return new Promise<CmdExecutionResult>((resolve) => {
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let timedOut = false;
    let spawnError: string | undefined;
    let settled = false;

    const finish = (exitCode: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutHandle);
      clearTimeout(graceHandle);
      const elapsedMs = Date.now() - startedAt;
      const stdoutText = decodeOutputBuffer(Buffer.concat(stdoutChunks));
      const stderrText = decodeOutputBuffer(Buffer.concat(stderrChunks));
      resolve({
        cmdLine,
        cwd,
        exitCode,
        stdout: stdoutTruncated
          ? `${stdoutText}\n... (truncated, ${MAX_OUTPUT_BYTES}B cap)`
          : stdoutText,
        stderr: stderrTruncated
          ? `${stderrText}\n... (truncated, ${MAX_OUTPUT_BYTES}B cap)`
          : stderrText,
        elapsedMs,
        timedOut,
        ...(spawnError ? { spawnError } : {}),
      });
    };

    let child;
    try {
      child = spawn(wrappedCmdLine, {
        cwd,
        shell: true,
        windowsHide: true,
        env: {
          ...process.env,
          PYTHONUTF8: process.env.PYTHONUTF8 ?? '1',
          PYTHONIOENCODING: process.env.PYTHONIOENCODING ?? 'utf-8',
        },
      });
    } catch (err) {
      spawnError = err instanceof Error ? err.message : String(err);
      finish(-1);
      return;
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdoutTruncated) return;
      const remaining = MAX_OUTPUT_BYTES - stdoutBytes;
      if (remaining <= 0) {
        stdoutTruncated = true;
        return;
      }
      if (chunk.length <= remaining) {
        stdoutChunks.push(chunk);
        stdoutBytes += chunk.length;
      } else {
        stdoutChunks.push(chunk.subarray(0, remaining));
        stdoutBytes = MAX_OUTPUT_BYTES;
        stdoutTruncated = true;
      }
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrTruncated) return;
      const remaining = MAX_OUTPUT_BYTES - stderrBytes;
      if (remaining <= 0) {
        stderrTruncated = true;
        return;
      }
      if (chunk.length <= remaining) {
        stderrChunks.push(chunk);
        stderrBytes += chunk.length;
      } else {
        stderrChunks.push(chunk.subarray(0, remaining));
        stderrBytes = MAX_OUTPUT_BYTES;
        stderrTruncated = true;
      }
    });

    child.on('error', (err) => {
      spawnError = err.message;
      finish(-1);
    });

    child.on('close', (code) => {
      finish(typeof code === 'number' ? code : -1);
    });

    const timeoutHandle = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGTERM');
      } catch {
      }
    }, CMD_TIMEOUT_MS);
    const graceHandle = setTimeout(() => {
      if (!settled) {
        try {
          child.kill('SIGKILL');
        } catch {
        }
      }
    }, CMD_TIMEOUT_MS + CMD_KILL_GRACE_MS);
  });
}

export interface BuiltinDesktopCommandDeps {
  getGoalController: () => GoalController | null;
  getLearnController: () => LearnController | null;
  isLearnEnabled: () => boolean;
  isLearnEnabledForListing?: () => boolean;
  remoteInvoke: (deviceId: string, channel: string, args: unknown[]) => Promise<unknown>;
}

function extractErrorCode(err: unknown): string | null {
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && code.length > 0) return code;
  const msg = err instanceof Error ? err.message : '';
  const m = /^\[([A-Z0-9_]+)\]/.exec(msg);
  return m ? m[1] : null;
}

function isRemoteUnsupported(err: unknown): boolean {
  const code = extractErrorCode(err);
  return code === 'DEVICE_LINK_CHANNEL_NOT_ALLOWED' || code === 'NOT_FOUND';
}

export function registerBuiltinDesktopCommands(
  registry: DesktopCommandRegistry,
  deps: BuiltinDesktopCommandDeps,
): void {
  for (const name of ['cindy-make-doctor', 'cindy-make'] as const)
    registry.register(
      createMakeDoctorCommand({
        name,
        isVisible: () => false,
        description: () =>
          t(name === 'cindy-make' ? 'cindyMake.description' : 'cindyMakeDoctor.description'),
        environment: (ctx) =>
          createMakeToolchainEnvironment(app.getPath('userData'), {
            forceManagedTools: ctx.forceManagedTools === true,
          }),
        allowInstallTest: () => !app.isPackaged,
        searchUpstream: async (request, signal) => {
          const { outboundFetch } = await import('../maker-host/outbound-fetch.desktop.js');
          const runtime = await resolveMakeRuntime(
            { packaged: app.isPackaged, version: app.getVersion() },
            signal,
          );
          return searchCindyUpstream(request, signal, { fetch: outboundFetch, ...runtime });
        },
        prepare: (runId, env, signal, publish) =>
          prepareCindyMakeEnvironment(
            runId,
            env,
            makeToolRoot(app.getPath('userData')),
            signal,
            publish,
          ),
        prepareSource: async (runId, env, signal, publish, options) => {
          const version = app.getVersion();
          const channel = !app.isPackaged
            ? 'dev'
            : /-beta(?:\.|$)/i.test(version)
              ? 'beta'
              : 'release';
          const result = await prepareCindySource(
            env,
            makeSourceRoot(app.getPath('userData')),
            { channel, version },
            signal,
            (progress) => {
              publish({
                runId,
                platform: env.platform,
                arch: env.arch,
                mode: 'prepare',
                status:
                  progress.status === 'preparing'
                    ? 'running'
                    : progress.status === 'ready'
                      ? 'completed'
                      : progress.status,
                checks: [],
                source: {
                  status:
                    options?.clearOnly && progress.status === 'ready' ? 'missing' : progress.status,
                  path: progress.path,
                  channel: progress.target.channel,
                  version: progress.target.version,
                  ref: progress.target.ref,
                  commit: progress.commit,
                  branch: progress.branch,
                  currentBranch: progress.currentBranch,
                  baseCommit: progress.baseCommit,
                  mainCommit: progress.mainCommit,
                  mainRemoteCommit: progress.mainRemoteCommit,
                  mainBehind: progress.mainBehind,
                  mainAhead: progress.mainAhead,
                  error: progress.error,
                  phase: progress.phase,
                  progress: progress.progress,
                  dependencies: progress.dependencies,
                },
              });
            },
            options,
          );
          return {
            runId,
            platform: env.platform,
            arch: env.arch,
            mode: 'prepare',
            status: result.status === 'ready' ? 'completed' : result.status,
            checks: [],
            source: {
              status: options?.clearOnly && result.status === 'ready' ? 'missing' : result.status,
              path: result.path,
              channel: result.target.channel,
              version: result.target.version,
              ref: result.target.ref,
              commit: result.commit,
              branch: result.branch,
              currentBranch: result.currentBranch,
              baseCommit: result.baseCommit,
              mainCommit: result.mainCommit,
              mainRemoteCommit: result.mainRemoteCommit,
              mainBehind: result.mainBehind,
              mainAhead: result.mainAhead,
              error: result.error,
            },
          };
        },
        publish: (ctx, doctorReport) => {
          const target =
            typeof ctx.senderWebContentsId === 'number'
              ? webContents.fromId(ctx.senderWebContentsId)
              : undefined;
          if (
            !target ||
            target.isDestroyed() ||
            !isTrustedAppRendererWindow(BrowserWindow.fromWebContents(target))
          )
            return;
          try {
            target.send(MAKER_PUSH.DESKTOP_COMMAND_TRIGGERED, { command: name, doctorReport });
          } catch {
          }
        },
      }),
    );
  registry.register(helpCommand((ctx) => broadcastDesktopCommand(buildPayload('help', ctx))));

  registry.register({
    name: 'clear',
    description:
      'Clears the current session context in place — wipes its messages and state without creating or switching to a new session. The session stays in the sidebar.',
    execute: (ctx) => broadcastDesktopCommand(buildPayload('clear', ctx)),
  });

  registry.register({
    name: 'side',
    get description() { return t('chat.sideChat.commandDescription'); },
    execute: (ctx) => sendDesktopCommandToSender(ctx, buildPayload('side', ctx)),
  });

  registry.register({
    name: 'cmd',
    description:
      'Run a shell command on this machine and show the output here. Cross-platform (uses cmd.exe on Windows, /bin/sh elsewhere). Example: /cmd ls -la',
    execute: async (ctx) => {
      const cmdLine = (ctx.args ?? '').trim();
      if (!cmdLine) {
        broadcastDesktopCommand({
          ...buildPayload('cmd', ctx),
          result: {
            cmdLine: '',
            cwd: ctx.workingDir ?? '',
            exitCode: -1,
            stdout: '',
            stderr: 'usage: /cmd <shell command>',
            elapsedMs: 0,
            timedOut: false,
            spawnError: 'empty command',
          },
        });
        return;
      }
      if (ctx.deviceId) {
        const cwd = ctx.workingDir ?? '';
        if (!cwd) {
          broadcastDesktopCommand({
            ...buildPayload('cmd', ctx),
            result: {
              cmdLine,
              cwd: '',
              exitCode: -1,
              stdout: '',
              stderr: '',
              elapsedMs: 0,
              timedOut: false,
              spawnError: 'remote session has no working directory',
            },
          });
          return;
        }
        log.info('/cmd remote exec ▶', { cmdLine, cwd, deviceId: ctx.deviceId });
        let result: CmdExecutionResult;
        try {
          result = (await deps.remoteInvoke(ctx.deviceId, 'desktop-cmd:run', [
            { cmdLine, cwd },
          ])) as CmdExecutionResult;
        } catch (err) {
          log.warn('/cmd remote exec failed', err);
          result = {
            cmdLine,
            cwd,
            exitCode: -1,
            stdout: '',
            stderr: '',
            elapsedMs: 0,
            timedOut: false,
            spawnError: isRemoteUnsupported(err)
              ? 'remote device does not support /cmd (app version too old)'
              : err instanceof Error
                ? err.message
                : String(err),
          };
        }
        broadcastDesktopCommand({ ...buildPayload('cmd', ctx), result });
        return;
      }
      const cwd = ctx.workingDir && ctx.workingDir.length > 0 ? ctx.workingDir : process.cwd();
      log.info('/cmd exec ▶', { cmdLine, cwd, sessionId: ctx.sessionId ?? '<none>' });
      const result = await runShellCommand({ cmdLine, cwd });
      log.info('/cmd exec ◀', {
        cmdLine,
        cwd,
        exitCode: result.exitCode,
        elapsedMs: result.elapsedMs,
        timedOut: result.timedOut,
        stdoutBytes: Buffer.byteLength(result.stdout, 'utf8'),
        stderrBytes: Buffer.byteLength(result.stderr, 'utf8'),
        spawnError: result.spawnError ?? null,
      });
      broadcastDesktopCommand({
        ...buildPayload('cmd', ctx),
        result,
      });
    },
  });

  registry.register({
    name: 'issue',
    description: `File feedback to the ${BRAND_NAME} team — the agent helps clarify details, then submits a GitHub issue after your confirmation. Usage: /issue [initial description]`,
    execute: (ctx) => {
      sendDesktopCommandToSender(ctx, buildPayload('issue', ctx));
    },
  });

  registry.register({
    name: 'review',
    description:
      'Review the current task in a fresh, memory-free, read-only reviewer task. Supports code changes, files, documents, and images. Usage: /review [focus or path]',
    execute: () => {
      throw new Error('/review must be started from a task composer');
    },
  });

  registry.register({
    name: 'goal',
    description:
      'Set an autonomous goal — the agent keeps working across turns until it is met, blocked, or the budget runs out. Usage: /goal <condition>. Clear with /goal clear.',
    execute: async (ctx) => {
      const arg = (ctx.args ?? '').trim();
      const sessionId = ctx.sessionId;
      if (!sessionId) {
        broadcastDesktopCommand({ ...buildPayload('goal', ctx), error: 'goal-no-session' });
        return;
      }
      const remoteGoal = ctx.deviceId
        ? {
            clearGoal: (id: string) => deps.remoteInvoke(ctx.deviceId!, 'maker:goal:clear', [id]),
            setGoal: (input: { sessionId: string; objective: string }) =>
              deps.remoteInvoke(ctx.deviceId!, 'maker:goal:set', [input]),
          }
        : null;
      const controller = deps.getGoalController();
      if (!remoteGoal && !controller) {
        broadcastDesktopCommand({ ...buildPayload('goal', ctx), error: 'goal-failed' });
        return;
      }
      const command = parseGoalCommand(arg);
      if (command.action === 'clear') {
        try {
          if (remoteGoal) await remoteGoal.clearGoal(sessionId);
          else await controller!.clearGoal(sessionId);
          broadcastDesktopCommand({ ...buildPayload('goal', ctx), goalAction: 'cleared' });
        } catch (err) {
          log.warn('/goal clearGoal failed', err);
          broadcastDesktopCommand({
            ...buildPayload('goal', ctx),
            error: isRemoteUnsupported(err) ? 'remote-unsupported' : 'goal-failed',
          });
        }
        return;
      }
      if (command.action === 'open-dialog') {
        broadcastDesktopCommand({ ...buildPayload('goal', ctx), goalAction: 'open-dialog' });
        return;
      }
      try {
        if (remoteGoal) await remoteGoal.setGoal({ sessionId, objective: arg });
        else await controller!.setGoal({ sessionId, objective: arg });
        broadcastDesktopCommand({ ...buildPayload('goal', ctx), goalAction: 'set' });
      } catch (err) {
        log.warn('/goal setGoal failed', err);
        broadcastDesktopCommand({
          ...buildPayload('goal', ctx),
          error: isRemoteUnsupported(err) ? 'remote-unsupported' : 'goal-failed',
        });
      }
    },
  });

  registry.register({
    name: 'learn',
    description:
      'Distill a reusable skill from anything you describe (a workflow, a repo, a URL, how you usually do X) — grounded in your usage history and profile, reviewed as a diff before saving. Bare /learn distills the current conversation; /learn hub:<slug> learns from a SkillHub skill. Usage: /learn [hub:<slug>] [what to learn]',
    isVisible: (ctx) => Boolean(ctx?.deviceId) || deps.isLearnEnabled(),
    isVisibleForListing: (ctx) => Boolean(ctx?.deviceId)
      || (deps.isLearnEnabledForListing ?? deps.isLearnEnabled)(),
    execute: async (ctx) => {
      const arg = (ctx.args ?? '').trim();
      if (!arg && !ctx.sessionId) {
        sendDesktopCommandToSender(ctx, { ...buildPayload('learn', ctx), error: 'learn-usage' });
        return;
      }
      const controller = ctx.deviceId ? null : deps.getLearnController();
      if (!ctx.deviceId && !controller) {
        sendDesktopCommandToSender(ctx, { ...buildPayload('learn', ctx), error: 'learn-failed' });
        return;
      }
      const hubMatch = /^hub:(?:(market|team):)?([a-z0-9][a-z0-9-]*)\s*/.exec(arg);
      const req = hubMatch
        ? {
            input: arg.slice(hubMatch[0].length).trim(),
            sourceKind: 'hub' as const,
            hubSlug: hubMatch[2],
            ...(hubMatch[1] ? { hubCatalogScope: hubMatch[1] as 'market' | 'team' } : {}),
            ...(ctx.sessionId ? { originSessionId: ctx.sessionId } : {}),
          }
        : {
            input: arg,
            sourceKind: (arg ? 'freetext' : 'session') as 'freetext' | 'session',
            ...(ctx.sessionId ? { originSessionId: ctx.sessionId } : {}),
          };
      try {
        const { runId } = ctx.deviceId
          ? ((await deps.remoteInvoke(ctx.deviceId, 'learn:start', [req])) as { runId: string })
          : await controller!.startLearn(req);
        sendDesktopCommandToSender(ctx, { ...buildPayload('learn', ctx), learnRunId: runId });
      } catch (err) {
        const code = extractErrorCode(err);
        log.warn('/learn startLearn failed', err);
        sendDesktopCommandToSender(ctx, {
          ...buildPayload('learn', ctx),
          error:
            code === 'LEARN_BUSY'
              ? 'learn-busy'
              : isRemoteUnsupported(err)
                ? 'remote-unsupported'
                : 'learn-failed',
        });
      }
    },
  });

  registry.register({
    name: 'workflows',
    description:
      'Show the progress of workflows running in this session — a live tree of the Workflow tool subtasks (status, tokens). Opens/expands the latest workflow progress card.',
    execute: (ctx) => broadcastDesktopCommand(buildPayload('workflows', ctx)),
  });

  registry.register(jumpSessionCommand);
}
