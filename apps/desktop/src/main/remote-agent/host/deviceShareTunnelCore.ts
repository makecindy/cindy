import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { LOCAL_AGENT_CLIENT, type DeviceHostedSession, type StartSessionOptions } from '@cindy/maker-core';
import { z } from 'zod';
import { DEVICE_SHARE_SHELL_MAX_SECONDS } from '../../../shared/deviceShare.js';
import { agentContentPathOptions, ExecutorWorkspace, projectPathText, type ExecutorPathAlias } from '../executor/workspace.js';
import { handleExecMcpRequest } from '../executor/ccMcp.js';
import { createRunTunnel, type TunnelHandlers, type TunnelHttpResponse } from './tunnel.js';

const sharedRouters = new WeakMap<DeviceHostedSession, { device: string; route: TunnelHandlers['http']; setShadow(dir: string, twin?: string | null, container?: string): void }>();
export function sharedModelRouter(hosted: DeviceHostedSession, device?: string) {
  const allowed = sharedRouters.get(hosted);
  if (!allowed || !device || device !== allowed.device) throw Error('DEVICE_SHARE_CONFLICTING_EXECUTOR');
  return allowed;
}

export type DeviceShareToolAction =
  | { kind: 'list' | 'stat' | 'mkdir'; path: string }
  | { kind: 'read'; path: string; offset?: number; limit?: number }
  | { kind: 'shell'; command: string; cwd?: string; timeout?: number }
  | { kind: 'write'; path: string; content: string }
  | { kind: 'edit'; path: string; oldText: string; newText: string; replaceAll: boolean };

interface DeviceShareTunnelOptions {
  binding: {
    shareId: string;
    workspaceId: string;
    workingDir: string;
    platform: 'win32' | 'linux' | 'darwin';
    permissionMode: 'ask' | 'plan' | 'bypassPermissions';
    canRequestWrite?: boolean;
    isGitRepo?: boolean;
    projectContext?: string;
    projectRoot?: string;
    localDir: string;
  };
  agentKind: string;
  modelDeviceId?: string;
  invoke(shareId: string, request: unknown): Promise<unknown>;
  currentMode?(): string | undefined;
  authorize(action: DeviceShareToolAction): Promise<boolean>;
  signal: AbortSignal;
}

const response = z.object({ text: z.string().max(1_048_576), exitCode: z.number().int().optional(), timedOut: z.literal(true).optional() }).strict();
const filename = z.string().min(1).max(4096).refine(value => !value.includes('\0'));
const content = z.string().max(524288);
const nodeType = z.enum(['file', 'directory', 'symlink']);
const stat = z.object({ type: nodeType, size: z.number().nonnegative(), mtimeMs: z.number() });
const entries = z.array(z.object({ name: filename, type: nodeType }));
const command = z.string().min(1).max(65536);
const rangeFields = { offset: z.number().int().nonnegative().optional(), limit: z.number().int().positive().optional() };
const toolSchemas = {
  Read: z.object({ file_path: filename, ...rangeFields }).strict(),
  ReadDir: z.object({ path: filename }).strict(),
  Bash: z.object({ command, description: z.string().optional(), run_in_background: z.literal(false).optional() }).strict(),
  Write: z.object({ file_path: filename, content }).strict(),
  Edit: z.object({ file_path: filename, old_string: content.min(1), new_string: content, replace_all: z.boolean().optional() }).strict(),
};
const tools = [
  ['Read', 'Read a UTF-8 file on the shared device.', ['file_path'], ['offset', 'limit']],
  ['ReadDir', 'List directory entries on the shared device.', ['path'], []],
  ['Bash', 'Run a foreground command on the shared device in the task directory.', ['command'], ['description']],
  ['Write', 'Write a UTF-8 file on the shared device.', ['file_path', 'content'], []],
  ['Edit', 'Replace an exact string on the shared device.', ['file_path', 'old_string', 'new_string'], ['replace_all']],
] as const;
function definitions(readonly: boolean) {
  return tools.filter(([name]) => !readonly || name === 'Read' || name === 'ReadDir').map(([name, description, required, optional]) => ({
    name, description, inputSchema: {
      type: 'object', additionalProperties: false, required,
      properties: Object.fromEntries([...required, ...optional].map(key =>
        [key, { type: key === 'replace_all' ? 'boolean' : key === 'offset' || key === 'limit' ? 'integer' : 'string' }])),
    },
  }));
}

function json(status: number, value: unknown): TunnelHttpResponse {
  return { status, headers: [['content-type', 'application/json']], body: Buffer.from(JSON.stringify(value)) };
}

export async function createDeviceShareTunnel(options: DeviceShareTunnelOptions): Promise<{
  deviceHosted: DeviceHostedSession;
  agentKind: string;
  localDir: string;
  close(): void;
}> {
  const { binding, agentKind, signal, authorize, invoke } = options;
  signal.throwIfAborted();
  if (agentKind !== 'codex' && agentKind !== 'claude-code' && agentKind !== 'acp' && agentKind !== 'pi') throw new Error('DEVICE_SHARE_ENGINE_UNSUPPORTED');
  const { shareId, workspaceId, workingDir, platform, permissionMode } = binding;
  const paths = platform === 'win32' ? path.win32 : path.posix;
  if (!paths.isAbsolute(workingDir) || !['plan', 'ask', 'bypassPermissions'].includes(permissionMode)
    || !shareId || !workspaceId) throw new Error('DEVICE_SHARE_INVALID_WORKSPACE');
  const lifetime = new AbortController();
  let mappings: ExecutorPathAlias[] = [];
  const modelPaths = (dir: string) => /^[a-z]:|^\\\\/i.test(dir) ? path.win32 : path.posix;
  const inside = (native: typeof path, base: string, value: string, strict = false) => {
    const relative = native.relative(base, value);
    if (!relative) return !strict;
    return !native.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + native.sep);
  };
  const location = (raw: string) => {
    const value = filename.parse(raw);
    if (/^[a-z]:(?![/\\])/i.test(value)) throw new Error('DEVICE_SHARE_INVALID_PATH');
    for (const { from, to } of mappings) {
      const native = modelPaths(from);
      if (!native.isAbsolute(value) || !inside(native, from, value)) continue;
      const mapped = paths.resolve(to, ...native.relative(from, value).split(native.sep));
      if (!inside(paths, to, mapped)) throw Error('DEVICE_SHARE_INVALID_PATH');
      return mapped;
    }
    if (options.modelDeviceId) {
      const absolute = paths.isAbsolute(value);
      if (!absolute && path.win32.isAbsolute(value)) throw Error('DEVICE_SHARE_INVALID_PATH');
      const resolved = paths.resolve(workingDir, value);
      if (!inside(paths, binding.projectRoot ?? workingDir, resolved)) throw Error('DEVICE_SHARE_INVALID_PATH');
      return resolved;
    }
    if (path.isAbsolute(value) && binding.localDir && inside(path, binding.localDir, value)) {
      return paths.resolve(workingDir, ...path.relative(binding.localDir, value).split(path.sep));
    }
    return paths.resolve(workingDir, value);
  };

  const projectContent = (text: string) => content.parse(projectPathText(text, mappings, 'text', undefined, agentContentPathOptions));
  let shellTimeout: boolean | undefined;
  async function run(action: DeviceShareToolAction, requestSignal?: AbortSignal) {
    const active = requestSignal ? AbortSignal.any([lifetime.signal, requestSignal]) : lifetime.signal;
    active.throwIfAborted();
    if (action.kind === 'shell' && mappings.length) {
      if (platform === 'win32' && /['$"\x60\r\n]/.test(workingDir)) throw Error('DEVICE_SHARE_INVALID_PATH');
      action = { ...action, command: command.parse(ExecutorWorkspace.projectCommand(action.command, mappings, 'bash', platform)) };
    }
    if (mappings.length && action.kind === 'write' && (agentKind !== 'pi' || !action.content.includes('\0'))) {
      action = { ...action, content: projectContent(action.content) };
    }
    if (mappings.length && action.kind === 'edit') {
      action = { ...action, oldText: projectContent(action.oldText), newText: projectContent(action.newText) };
    }
    const mutation = action.kind !== 'read' && action.kind !== 'stat' && action.kind !== 'list';
    const liveMode = () => options.currentMode ? options.currentMode() : permissionMode;
    const mode = liveMode();
    const ask = mode === 'ask' || mode === 'auto' || mode === 'default' || mode === 'acceptEdits';
    const transition = mutation && permissionMode === 'plan' && binding.canRequestWrite === true;
    const approval = mutation && (transition || permissionMode === 'ask' || ask);
    if (mutation && (permissionMode === 'plan' && !transition || !ask && mode !== 'bypassPermissions'))
      throw new Error('DEVICE_SHARE_DENIED');
    if (action.kind === 'shell' && action.timeout !== undefined && shellTimeout === undefined) {
      const info = await invoke(shareId, { op: 'describe' });
      shellTimeout = z.object({ shellTimeout: z.boolean().optional() }).parse(info).shellTimeout === true;
      active.throwIfAborted();
      if (mode !== liveMode()) throw new Error('DEVICE_SHARE_DENIED');
    }
    if (mutation && (approval && await authorize(Object.freeze(action)) !== true || mode !== liveMode()))
      throw new Error('DEVICE_SHARE_DENIED');
    active.throwIfAborted();
    const requestId = randomUUID();
    const cancel = () => { void invoke(shareId, { op: 'cancel', workspaceId, requestId }).catch(() => undefined); };
    active.addEventListener('abort', cancel, { once: true });
    let legacyTimer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    if (action.kind === 'shell' && action.timeout !== undefined && !shellTimeout) {
      const { timeout, ...legacy } = action;
      action = legacy;
      legacyTimer = setTimeout(() => {
        if (active.aborted) return;
        timedOut = true;
        cancel();
      }, timeout * 1000);
    }
    try {
      const value = await invoke(shareId, { op: 'execute', workspaceId, requestId, action, ...(transition ? { requestedMode: 'ask' } : {}), ...(approval ? { approved: true } : {}) });
      active.throwIfAborted();
      return response.parse(value);
    } catch (error) {
      if (timedOut && !active.aborted) return response.parse({ text: '', timedOut: true });
      throw error;
    } finally {
      clearTimeout(legacyTimer);
      active.removeEventListener('abort', cancel);
    }
  }

  async function call(name: string, raw: unknown, stop?: AbortSignal): Promise<string> {
    switch (name) {
      case 'Read': {
        const args = toolSchemas.Read.parse(raw);
        const { file_path, ...range } = args;
        return (await run({ kind: 'read', path: location(file_path), ...range }, stop)).text;
      }
      case 'ReadDir':
        return (await run({ kind: 'list', path: location(toolSchemas.ReadDir.parse(raw).path) }, stop)).text;
      case 'Bash': {
        const result = await run({ kind: 'shell', command: toolSchemas.Bash.parse(raw).command }, stop);
        return result.exitCode ? result.text + '\nExit code ' + result.exitCode : result.text;
      }
      case 'Write': {
        const args = toolSchemas.Write.parse(raw);
        return (await run({ kind: 'write', path: location(args.file_path), content: args.content }, stop)).text;
      }
      case 'Edit': {
        const args = toolSchemas.Edit.parse(raw);
        return (await run({ kind: 'edit', path: location(args.file_path), oldText: args.old_string,
          newText: args.new_string, replaceAll: args.replace_all === true }, stop)).text;
      }
      default: throw new Error('DEVICE_SHARE_UNSUPPORTED_TOOL');
    }
  }

  async function pi(op: string, raw: unknown, stop: AbortSignal) {
    if (op === 'exec.run') {
      const args = z.object({ command, cwd: filename, timeout: z.number().finite().optional() }).strict().parse(raw);
      const cwd = location(args.cwd);
      const relative = paths.relative(workingDir, cwd);
      if (paths.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + paths.sep)) throw new Error('DEVICE_SHARE_INVALID_CWD');
      const timeout = args.timeout && args.timeout > 0 ? Math.min(args.timeout, DEVICE_SHARE_SHELL_MAX_SECONDS) : undefined;
      const result = await run({ kind: 'shell', command: args.command, ...(relative ? { cwd } : {}), ...(timeout ? { timeout } : {}) }, stop);
      return { output: Buffer.from(result.text).toString('base64'),
        ...(result.timedOut ? { timedOut: true, exitCode: null } : { exitCode: result.exitCode ?? 0 }) };
    }
    if (op === 'fs.read') {
      const { path: file, ...range } = z.object({ path: filename, ...rangeFields }).strict().parse(raw);
      return { data: Buffer.from((await run({ kind: 'read', path: location(file), ...range }, stop)).text).toString('base64') };
    }
    const args = z.object({ path: filename, mode: z.literal('write').optional(), data: z.string().max(699052).optional() }).strict().parse(raw);
    const file = location(args.path);
    switch (op) {
      case 'fs.mime': return { mime: null };
      case 'fs.access':
      case 'fs.stat': return stat.parse(JSON.parse((await run({ kind: 'stat', path: file }, stop)).text));
      case 'fs.readdir': return { entries: entries.parse(JSON.parse((await run({ kind: 'list', path: file }, stop)).text)).map(item => item.name) };
      case 'fs.mkdir':
        await run({ kind: 'mkdir', path: file }, stop);
        return {};
      case 'fs.write': {
        if (args.data === undefined) throw new Error('DEVICE_SHARE_INVALID_DATA');
        const decoded = Buffer.from(args.data, 'base64');
        if (decoded.toString('base64') !== args.data) throw new Error('DEVICE_SHARE_INVALID_DATA');
        await run({ kind: 'write', path: file, content: content.parse(new TextDecoder('utf-8', { fatal: true }).decode(decoded)) }, stop);
        return {};
      }
      default: throw new Error('DEVICE_SHARE_UNSUPPORTED_TOOL');
    }
  }

  const handlers: TunnelHandlers = {
    allowWebSockets: false,
    wsOpen() {}, wsMessage() {}, wsClose() {},
    async http(request, stop) {
      try {
        lifetime.signal.throwIfAborted();
        if (request.path === '/mcp/cindy_exec' && agentKind !== 'pi') {
          return await handleExecMcpRequest({
            toolDefinitions: () => definitions(permissionMode === 'plan' && !binding.canRequestWrite),
            async callTool(name, raw, aborted) {
              try { return { content: [{ type: 'text', text: await call(name, raw, aborted) }] }; }
              catch { return { isError: true, content: [{ type: 'text', text: 'Shared device operation denied or unavailable.' }] }; }
            },
          }, request.method, request.body, stop);
        }
        if (agentKind === 'pi' && request.method === 'POST' && request.path.startsWith('/exec/')) {
          return json(200, await pi(request.path.slice(6), JSON.parse(request.body?.toString('utf8') ?? ''), stop));
        }
        return json(404, { error: { message: 'Tool unavailable.' } });
      } catch { return json(403, { error: { message: 'Shared device operation denied or unavailable.' } }); }
    },
  };
  const tunnel = options.modelDeviceId ? undefined : await createRunTunnel(handlers);
  const close = () => {
    if (lifetime.signal.aborted) return;
    signal.removeEventListener('abort', close);
    lifetime.abort();
    void tunnel?.close().catch(() => undefined);
  };
  signal.addEventListener('abort', close, { once: true });
  if (signal.aborted) { close(); signal.throwIfAborted(); }
  const deviceHosted: DeviceHostedSession = {
    workingDir, extraDirs: [], writableDirs: [], platform, pathPlatform: platform, piReadRanges: true,
    shell: platform === 'win32' ? 'powershell' : '/bin/sh', isGitRepo: binding.isGitRepo ?? false,
    ...(binding.projectContext ? { projectContext: binding.projectContext } : {}),
    tunnelUrl: tunnel?.url ?? '', tunnelToken: tunnel?.token ?? '', mcpServers: [], linkActivity: tunnel?.linkActivity,
  };
  if (options.modelDeviceId) sharedRouters.set(deviceHosted, {
    device: options.modelDeviceId, route: handlers.http,
    setShadow(dir, twin, container) {
      const root = binding.projectRoot ?? workingDir;
      mappings = [dir, ...(twin ? [twin] : [])].flatMap(from => {
        const native = modelPaths(from);
        const aliases = [{ from, to: workingDir }];
        let to = workingDir;
        while (container && inside(paths, root, to, true)) {
          from = native.dirname(from);
          if (!inside(native, container, from, true)) break;
          to = paths.dirname(to);
          aliases.push({ from, to });
        }
        return aliases;
      }).sort((a, b) => b.from.length - a.from.length);
    },
  });
  return { close, agentKind, localDir: binding.localDir, deviceHosted };
}

export function attachDeviceShareTools(opts: StartSessionOptions, tunnel: Awaited<ReturnType<typeof createDeviceShareTunnel>>): void {
  if (opts[LOCAL_AGENT_CLIENT] || opts.deviceHosted || opts.remoteHostId || opts.reviewMode || opts.readOnlyTools
    || !tunnel.localDir || path.resolve(opts.workingDir) !== path.resolve(tunnel.localDir)) {
    throw new Error('DEVICE_SHARE_CONFLICTING_EXECUTOR');
  }
  const hosted = tunnel.deviceHosted;
  switch (tunnel.agentKind) {
    case 'codex':
      opts[LOCAL_AGENT_CLIENT] = {
        hostToolsOnly: true,
        sharedWorkspace: { workingDir: hosted.workingDir, platform: hosted.platform, shell: hosted.shell,
          ...(hosted.projectContext ? { projectContext: hosted.projectContext, isGitRepo: hosted.isGitRepo } : {}) },
        storageDirectory: path.join(tunnel.localDir, '.cindy-device-share'),
        mcpName: 'cindy_exec',
        url: hosted.tunnelUrl + '/mcp/cindy_exec',
        token: hosted.tunnelToken,
      };
      break;
    case 'claude-code':
    case 'pi':
    case 'acp':
      opts.deviceHosted = hosted;
      break;
    default: throw new Error('DEVICE_SHARE_ENGINE_UNSUPPORTED');
  }
}
