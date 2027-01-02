import { sanitizeNavIconFile, type NavIconWarning, type NavIconResult } from '@cindy/plugin-protocol/nav-icon';
import { getPluginToolUi, hasInvalidGhostNavIcon } from '@cindy/plugin-protocol';
import { MCP_APPS_MAX_BYTES } from '../mcp-apps/protocol.js';
import interactiveExampleManifest from '../../../resources/system-skills/cindy-plugin-creator/references/examples/interactive-pages/static/ghost.json?raw';
import interactiveExampleMain from '../../../resources/system-skills/cindy-plugin-creator/references/examples/interactive-pages/static/main.js?raw';
import interactiveExampleHtml from '../../../resources/system-skills/cindy-plugin-creator/references/examples/interactive-pages/static/ui/page.html?raw';
import { PLUGIN_UI_MIN_CINDY_VERSION, compareCindyVersions, pluginHasToolUi } from '@cindy/plugin-protocol';

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { promisify } from 'node:util';

import JSZip from 'jszip';

import {
  authorDeclaredNamespaceReason,
  PLUGIN_MEMBER_UPLOAD_MAX_ARCHIVE_BYTES,
  PLUGIN_MEMBER_UPLOAD_MAX_UNCOMPRESSED_BYTES,
  PLUGIN_MEMBER_UPLOAD_MAX_ZIP_ENTRIES,
} from '@cindy/plugin-protocol';

import {
  GHOST_ICON_PORTABLE_MAX_BYTES,
  GHOST_INSTALL_MANIFEST_MAX_BYTES,
  GHOST_MANUAL_ENTRY_FILE,
  GHOST_MANUAL_MD_MAX_BYTES,
  GHOST_MANIFEST_FILE,
  GHOST_SKILL_MD_MAX_BYTES,
  isValidNewGhostId,
  validateGhostManifest,
  type GhostManifest,
} from '../../shared/ghost.js';
import {
  GHOST_MANIFEST_MAX_BYTES,
  readBoundedFileNoFollow,
  readBoundedFileNoFollowWithStat,
} from '../utils/readBoundedFile.js';
import {
  decodeGhostManualMarkdown,
  ghostManualLogicalPathForEntry,
} from './ghostManualValidation.js';
import { checkGhostReadmeForPack } from './ghostReadme.js';
import { validateGhostLocaleResourcesInDirectory } from './ghostLocaleFiles.js';
import { GHOST_SIGNATURE_FILE } from './ghostSignature.js';
import {
  ARCHIVE_REGULAR_0644,
  unixRegularFilePermissionsForArchive,
} from './ghostZipPermissions.js';
import { isPathInsideDir } from './dirDeposit.js';
import { brokerRedirectPortDeclarationIssue } from './ghostBrokerRedirectPort.js';
import { checkSkillMdConsistency } from './skillSlot.js';

const realpathNative = promisify(fs.realpath.native);

async function resolveThroughExistingAncestor(inputPath: string): Promise<string> {
  let cursor = path.resolve(inputPath);
  const tail: string[] = [];
  while (true) {
    try {
      const real = await realpathNative(cursor);
      return path.join(real, ...tail);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const parent = path.dirname(cursor);
      if (parent === cursor) return path.resolve(inputPath);
      tail.unshift(path.basename(cursor));
      cursor = parent;
    }
  }
}

async function pathHasLinkSegment(inputPath: string): Promise<boolean> {
  const resolved = path.resolve(inputPath);
  const root = path.parse(resolved).root;
  let current = root;
  const relative = path.relative(root, resolved);
  for (const segment of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    const stat = await fs.promises.lstat(current);
    if (!stat.isSymbolicLink()) continue;
    const tempRoot = path.resolve(os.tmpdir());
    const targetRel = path.relative(tempRoot, resolved);
    if (targetRel.startsWith(`..${path.sep}`) || path.isAbsolute(targetRel)) return true;
    try {
      const realSegment = await realpathNative(current);
      const realTempRoot = await realpathNative(tempRoot);
      const tempRel = path.relative(realSegment, realTempRoot);
      if (
        tempRel === '' ||
        tempRel.startsWith(`..${path.sep}`) ||
        path.isAbsolute(tempRel) ||
        !(await fs.promises.stat(current)).isDirectory()
      ) {
        return true;
      }
    } catch {
      return true;
    }
  }
  return false;
}

const MAX_BASIC_FILES = 256;
const MAX_NODE_FILES = PLUGIN_MEMBER_UPLOAD_MAX_ZIP_ENTRIES;
const MAX_BASIC_TOTAL_BYTES = 32 * 1024 * 1024;
const MAX_NODE_TOTAL_BYTES = PLUGIN_MEMBER_UPLOAD_MAX_UNCOMPRESSED_BYTES;
const MAX_BASIC_CINDY_BYTES = 8 * 1024 * 1024;
const MAX_NODE_CINDY_BYTES = PLUGIN_MEMBER_UPLOAD_MAX_ARCHIVE_BYTES;

const FORGE_ZIP_ENTRY_DATE = new Date(Date.UTC(2020, 0, 1));
const FORGE_AI_ICON_PATH = 'assets/icon.png';

function shouldSkip(name: string): boolean {
  if (name.startsWith('.')) return true;
  if (name.toLowerCase() === 'node_modules') return true;
  if (name.toLowerCase().endsWith('.cindy')) return true;
  return false;
}

type ForgeNavIconReport = { changes: string[]; warnings: NavIconWarning[] };

export interface ForgePackOptions extends ForgeOutsideGrantOptions {
  sessionWorkdir?: string | null;
  forbiddenRootDirs?: readonly string[];
  iconPng?: Buffer;
}

export type ForgePackResult =
  | { ok: true; cindyPath: string; manifest: GhostManifest; buf: Buffer; navIcon?: ForgeNavIconReport }
  | {
      ok: false;
      errorCode:
        | 'DIR_NOT_FOUND'
        | 'MANIFEST_INVALID'
        | 'ENTRY_MISSING'
        | 'TOO_LARGE'
        | 'INTERNAL'
        | 'SOURCE_OUTSIDE_WORKDIR'
        | 'SOURCE_IS_INSTALLED_PLUGIN'
        | 'PERMISSION_DENIED';
      message: string;
      navIcon?: Extract<NavIconResult, { ok: false }> & { file: string };
    };

export type ForgePreparedResult =
  | (Omit<Extract<ForgePackResult, { ok: true }>, 'cindyPath'> & { sourceDir: string })
  | Extract<ForgePackResult, { ok: false }>;

export const FORGE_SCAFFOLD_TEMPLATES = [
  'plain',
  'agent-action',
  'node-json-rpc',
  'node-mcp',
] as const;
export type ForgeScaffoldTemplate = (typeof FORGE_SCAFFOLD_TEMPLATES)[number];

export type ForgeScaffoldResult =
  | {
      ok: true;
      dir: string;
      template: ForgeScaffoldTemplate;
      files: string[];
      nextSteps: string[];
    }
  | {
      ok: false;
      errorCode: 'INVALID_INPUT' | 'TARGET_EXISTS' | 'PERMISSION_DENIED' | 'INTERNAL';
      message: string;
    };

interface ForgeScaffoldInput {
  dir: string;
  template: ForgeScaffoldTemplate;
  withUi?: boolean;
  id: string;
  name: string;
  description?: string;
  whenToUse?: string;
  minCindyVersion: string;
}

export interface ForgeScaffoldWriteRequest {
  parentDir: string;
  targetName: string;
  expectedParent: {
    realPath: string;
    dev: bigint;
    ino: bigint;
  };
  files: Array<{ path: string; base64: string }>;
}

export type ForgeScaffoldWriteResult =
  { ok: true } | { ok: false; errorCode: 'TARGET_EXISTS' | 'INTERNAL' | 'PERMISSION_DENIED'; message: string };

export type ForgeScaffoldWriter = (
  request: ForgeScaffoldWriteRequest,
) => Promise<ForgeScaffoldWriteResult>;

const FORGE_OUTSIDE_GRANT_STALE_MESSAGE =
  'Task or Plan permissions changed; retry with the current scope.';

type ForgeOutsideGrantOptions = {
  allowOutsideWorkdir?: boolean;
  authorizedDir?: string;
  isCurrent?: () => boolean;
};

function staleForgeGrant(
  options?: ForgeOutsideGrantOptions,
): { ok: false; errorCode: 'PERMISSION_DENIED'; message: string } | null {
  if (!options?.isCurrent && (!options?.allowOutsideWorkdir || !options.authorizedDir)) return null;
  if (options.isCurrent?.() === true) return null;
  return { ok: false, errorCode: 'PERMISSION_DENIED', message: FORGE_OUTSIDE_GRANT_STALE_MESSAGE };
}

function scaffoldManifest(input: ForgeScaffoldInput): Record<string, unknown> {
  const description = input.description?.trim();
  const whenToUse = input.whenToUse?.trim();
  const common = {
    schemaVersion: 3,
    minCindyVersion: input.minCindyVersion,
    id: input.id,
    name: input.name,
    version: '1.0.0',
    kind: 'chip',
    entry: 'main.js',
  };
  if (input.template === 'agent-action') {
    return {
      ...common,
      description: description || '用一张卡片选择继续当前对话、从这里分叉或新建任务。',
      whenToUse: whenToUse || `用户想试用「${input.name}」的操作卡片，选择继续、分叉或新建任务时`,
      card: {},
      agent: {},
      tools: [
        {
          name: 'show_agent_actions',
          description: '显示继续、分叉或新建 Agent 会话的操作卡片。',
          parameters: { type: 'object', properties: {} },
        },
      ],
    };
  }
  if (input.template === 'node-json-rpc') {
    return {
      ...common,
      description: description || '把输入的文字原样返回，检查本地进程能否正常响应。',
      whenToUse: whenToUse || `用户想测试「${input.name}」的本地进程通信或文字回传时`,
      tools: [
        {
          name: 'node_echo',
          description: '通过随包 Node 工作进程原样返回一段文字。',
          parameters: {
            type: 'object',
            properties: { text: { type: 'string', description: '要交给 Node 的文字' } },
            required: ['text'],
          },
        },
      ],
      node: {
        entry: 'node/worker.cjs',
        protocol: 'json-rpc-stdio',
        lifecycle: 'on-demand',
        idleTimeoutSeconds: 120,
      },
    };
  }
  if (input.template === 'node-mcp') {
    return {
      ...common,
      description: description || '把输入的文字原样返回，检查本地 MCP 服务是否连通。',
      whenToUse: whenToUse || `用户想测试「${input.name}」的 MCP 服务连接或文字回传时`,
      tools: [
        {
          name: 'echo_via_mcp',
          description: '调用随包 stdio MCP 的 echo 工具。',
          parameters: {
            type: 'object',
            properties: { text: { type: 'string', description: '要交给 MCP 的文字' } },
            required: ['text'],
          },
        },
      ],
      node: {
        entry: 'node/worker.cjs',
        protocol: 'mcp-stdio',
        lifecycle: 'on-demand',
        idleTimeoutSeconds: 120,
      },
    };
  }
  return {
    ...common,
    description: description || '发送一句问候，检查插件能否正常响应。',
    whenToUse: whenToUse || `用户想测试「${input.name}」是否正常运行或查看问候示例时`,
    tools: [
      {
        name: 'hello',
        description: '返回一句问候，用来确认插件已经正常工作。',
        parameters: { type: 'object', properties: {} },
      },
    ],
  };
}

function plainMainSource(): string {
  return `cindy.onHostMessage(async function (msg) {
  if (msg.type !== 'tool-call' || msg.tool !== 'hello') return;
  await cindy.send({
    type: 'tool-result',
    callId: msg.callId,
    ok: true,
    result: { message: '插件已经正常工作。' }
  });
});
`;
}

function agentActionMainSource(): string {
  return `cindy.onHostMessage(async function (msg) {
  if (msg.type === 'tool-call' && msg.tool === 'show_agent_actions') {
    await cindy.send({
      type: 'card-update',
      callId: msg.callId,
      v: 2,
      html: '<div style="padding:12px"><p>让 Agent 接下来怎么做？</p><button data-ghost-action="continue">继续当前会话</button> <button data-ghost-action="fork">分叉会话</button> <button data-ghost-action="new">新建会话</button></div>',
      height: 150
    });
    await cindy.send({
      type: 'tool-result',
      callId: msg.callId,
      ok: true,
      result: { note: '请用户在卡片上选择下一步。' }
    });
    return;
  }

  if (msg.type !== 'event' || msg.name !== 'card-action') return;
  if (!msg.userActionToken) {
    await cindy.send({
      type: 'card-update',
      callId: msg.spawnCallId,
      v: 2,
      state: 'done',
      html: '<div style="padding:12px">这次点击没有拿到有效通行票，请重新点击原卡片。</div>',
      height: 110
    });
    return;
  }

  const mode = msg.actionId === 'fork' ? 'fork' : msg.actionId === 'new' ? 'new' : 'continue';
  const result = await cindy.agent.run({
    mode: mode,
    promptTemplate: '用户要求：{{user_message}}\\n插件事件：{{event_json}}\\n请继续处理。',
    userMessage: msg.prompt || '请继续处理当前任务',
    event: { actionId: msg.actionId, callId: msg.callId },
    userActionToken: msg.userActionToken,
    title: mode === 'new' ? '插件发起的新任务' : undefined
  });
  await cindy.send({
    type: 'card-update',
    callId: msg.spawnCallId,
    v: 2,
    state: 'done',
    html: result.ok
      ? '<div style="padding:12px">Agent 已收到任务。</div>'
      : '<div style="padding:12px">没有成功发给 Agent，请重新点击后再试。</div>',
    height: 110
  });
});
`;
}

function nodeJsonRpcMainSource(): string {
  return `cindy.onHostMessage(async function (msg) {
  if (msg.type !== 'tool-call' || msg.tool !== 'node_echo') return;
  const response = await cindy.node.request({
    method: 'echo',
    params: { text: String(msg.args.text || '') }
  });
  if (!response.ok) {
    await cindy.send({
      type: 'tool-result', callId: msg.callId, ok: false,
      errorCode: 'NODE_REQUEST_FAILED', message: response.message
    });
    return;
  }
  await cindy.send({
    type: 'tool-result', callId: msg.callId, ok: true,
    result: response.result
  });
});
`;
}

function nodeJsonRpcWorkerSource(): string {
  return `const readline = require('node:readline');

function reply(message) {
  process.stdout.write(JSON.stringify(message) + '\\n');
}

readline.createInterface({ input: process.stdin }).on('line', function (line) {
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    reply({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    return;
  }
  if (request.method === 'echo') {
    reply({ jsonrpc: '2.0', id: request.id, result: { text: String(request.params?.text || '') } });
    return;
  }
  reply({ jsonrpc: '2.0', id: request.id, error: { code: -32601, message: 'Method not found' } });
});
`;
}

function nodeMcpMainSource(): string {
  return `cindy.onHostMessage(async function (msg) {
  if (msg.type !== 'tool-call' || msg.tool !== 'echo_via_mcp') return;
  const response = await cindy.node.request({
    method: 'tools/call',
    params: { name: 'echo', arguments: { text: String(msg.args.text || '') } }
  });
  if (!response.ok) {
    await cindy.send({
      type: 'tool-result', callId: msg.callId, ok: false,
      errorCode: 'MCP_REQUEST_FAILED', message: response.message
    });
    return;
  }
  await cindy.send({
    type: 'tool-result', callId: msg.callId, ok: true,
    result: { mcpResult: response.result }
  });
});
`;
}

function nodeMcpWorkerSource(): string {
  return `const readline = require('node:readline');

function reply(message) {
  process.stdout.write(JSON.stringify(message) + '\\n');
}

readline.createInterface({ input: process.stdin }).on('line', function (line) {
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    reply({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    return;
  }
  if (request.method === 'notifications/initialized') return;
  if (request.method === 'initialize') {
    reply({
      jsonrpc: '2.0', id: request.id,
      result: {
        protocolVersion: request.params?.protocolVersion || '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: 'cindy-scaffold-mcp', version: '1.0.0' }
      }
    });
    return;
  }
  if (request.method === 'tools/list') {
    reply({
      jsonrpc: '2.0', id: request.id,
      result: { tools: [{
        name: 'echo', description: '原样返回文字',
        inputSchema: {
          type: 'object',
          properties: { text: { type: 'string' } },
          required: ['text']
        }
      }] }
    });
    return;
  }
  if (request.method === 'tools/call' && request.params?.name === 'echo') {
    reply({
      jsonrpc: '2.0', id: request.id,
      result: { content: [{ type: 'text', text: String(request.params.arguments?.text || '') }] }
    });
    return;
  }
  reply({ jsonrpc: '2.0', id: request.id, error: { code: -32601, message: 'Method not found' } });
});
`;
}

function scaffoldFiles(input: ForgeScaffoldInput): Record<string, string | Buffer> {
  const manifest = scaffoldManifest(input);
  if (input.withUi) {
    const example = JSON.parse(interactiveExampleManifest) as { tools: unknown[]; mcpApps: unknown };
    manifest.tools = [...(manifest.tools as unknown[]), ...example.tools];
    manifest.mcpApps = example.mcpApps;
  }
  const files: Record<string, string | Buffer> = {
    [GHOST_MANIFEST_FILE]: `${JSON.stringify(manifest, null, 2)}\n`,
    'main.js':
      input.template === 'agent-action'
        ? agentActionMainSource()
        : input.template === 'node-json-rpc'
          ? nodeJsonRpcMainSource()
          : input.template === 'node-mcp'
            ? nodeMcpMainSource()
            : plainMainSource(),
  };
  if (input.withUi) {
    const handler = interactiveExampleMain.replace('cindy.onHostMessage(handleInteractivePage);', '');
    files['main.js'] = handler + String(files['main.js']).replace(
      'cindy.onHostMessage(async function (msg) {',
      'cindy.onHostMessage(async function (msg) {\n  if (handleInteractivePage(msg)) return;',
    );
    files['ui/page.html'] = interactiveExampleHtml;
  }
  if (input.template === 'node-json-rpc') files['node/worker.cjs'] = nodeJsonRpcWorkerSource();
  if (input.template === 'node-mcp') files['node/worker.cjs'] = nodeMcpWorkerSource();
  return files;
}

function hasFsErrorCode(err: unknown, code: string): boolean {
  return Boolean(err && typeof err === 'object' && 'code' in err && err.code === code);
}

export async function scaffoldGhostDir(
  input: ForgeScaffoldInput,
  options?: {
    sessionWorkdir?: string | null;
    forbiddenRootDirs?: readonly string[];
    writeScaffold?: ForgeScaffoldWriter;
    allowOutsideWorkdir?: boolean;
    authorizedDir?: string;
    isCurrent?: () => boolean;
  },
): Promise<ForgeScaffoldResult> {
  if (input.withUi !== undefined && typeof input.withUi !== 'boolean')
    return { ok: false, errorCode: 'INVALID_INPUT', message: 'withUi 必须是布尔值' };
  if (input.withUi && (compareCindyVersions(input.minCindyVersion, PLUGIN_UI_MIN_CINDY_VERSION) ?? -1) < 0)
    return { ok: false, errorCode: 'INVALID_INPUT', message: `交互页面要求 minCindyVersion >= ${PLUGIN_UI_MIN_CINDY_VERSION}` };
  const template = input.template;
  if (!FORGE_SCAFFOLD_TEMPLATES.includes(template)) {
    return { ok: false, errorCode: 'INVALID_INPUT', message: `不认识的模板:${String(template)}` };
  }
  if (
    !path.isAbsolute(input.dir) ||
    path.resolve(input.dir) === path.parse(path.resolve(input.dir)).root
  ) {
    return { ok: false, errorCode: 'INVALID_INPUT', message: 'dir 必须是一个新的插件目录绝对路径' };
  }
  const resolved = path.resolve(input.dir);
  const workdir = options?.sessionWorkdir;
  if (!workdir) {
    return {
      ok: false,
      errorCode: 'INVALID_INPUT',
      message: '没有会话工作目录,无法确定骨架输出位置',
    };
  }
  let realWorkdir: string;
  try {
    realWorkdir = await realpathNative(path.resolve(workdir));
  } catch {
    return {
      ok: false,
      errorCode: 'INVALID_INPUT',
      message: '会话工作目录不存在,无法确定骨架输出位置',
    };
  }
  const staleGrant = staleForgeGrant(options);
  if (staleGrant) return staleGrant;
  let realTarget: string;
  try {
    realTarget = await resolveThroughExistingAncestor(resolved);
  } catch (err) {
    return {
      ok: false,
      errorCode: 'INTERNAL',
      message: err instanceof Error ? err.message : String(err),
    };
  }
  if (
    !realTarget.startsWith(`${realWorkdir}${path.sep}`)
    && realTarget !== realWorkdir
  ) {
    if (
      !options?.allowOutsideWorkdir
      || !options.authorizedDir
      || !isPathInsideDir(options.authorizedDir, realTarget)
      || !isPathInsideDir(realTarget, options.authorizedDir)
    ) {
      return { ok: false, errorCode: 'INVALID_INPUT', message: 'dir 必须在当前会话工作目录内' };
    }
  }
  for (const forbiddenRoot of options?.forbiddenRootDirs ?? []) {
    let resolvedForbiddenRoot: string;
    try {
      resolvedForbiddenRoot = await resolveThroughExistingAncestor(forbiddenRoot);
    } catch (err) {
      return {
        ok: false,
        errorCode: 'INTERNAL',
        message: err instanceof Error ? err.message : String(err),
      };
    }
    if (
      isPathInsideDir(resolvedForbiddenRoot, realTarget) ||
      isPathInsideDir(realTarget, resolvedForbiddenRoot)
    ) {
      return {
        ok: false,
        errorCode: 'INVALID_INPUT',
        message:
          'dir 不能落在已安装插件目录或 Host 管理的状态目录内,也不能是它们的上级目录;请在工作目录里换一个独立的作者目录',
      };
    }
  }
  const targetDir = options?.allowOutsideWorkdir && options.authorizedDir
    ? path.resolve(options.authorizedDir)
    : path.resolve(input.dir);
  const files = scaffoldFiles(input);
  const manifestRaw = files[GHOST_MANIFEST_FILE];
  if (typeof manifestRaw !== 'string') {
    return { ok: false, errorCode: 'INTERNAL', message: 'scaffold manifest 必须是 JSON 字符串' };
  }
  let scaffoldManifest: unknown;
  try {
    scaffoldManifest = JSON.parse(manifestRaw);
  } catch {
    return {
      ok: false,
      errorCode: 'INVALID_INPUT',
      message: '插件信息不合格:ghost.json 不是合法 JSON',
    };
  }
  const reservedScaffoldNamespace = authorDeclaredNamespaceReason(scaffoldManifest);
  if (reservedScaffoldNamespace) {
    return {
      ok: false,
      errorCode: 'INVALID_INPUT',
      message: `插件信息不合格:${reservedScaffoldNamespace}`,
    };
  }
  const validation = validateGhostManifest(scaffoldManifest);
  if (!validation.ok) {
    return {
      ok: false,
      errorCode: 'INVALID_INPUT',
      message: `插件信息不合格:${validation.reason}`,
    };
  }
  if (!isValidNewGhostId(validation.manifest.id)) {
    return {
      ok: false,
      errorCode: 'INVALID_INPUT',
      message: '新建插件 id 必须以小写字母开头，只能包含小写字母、数字和连字符，最长 32 个字符',
    };
  }
  const brokerPortIssue = brokerRedirectPortDeclarationIssue(validation.manifest);
  if (brokerPortIssue) {
    return { ok: false, errorCode: 'INVALID_INPUT', message: `插件信息不合格:${brokerPortIssue}` };
  }

  try {
    await fs.promises.lstat(targetDir);
    return {
      ok: false,
      errorCode: 'TARGET_EXISTS',
      message: `目标已经存在，不会覆盖:${targetDir}`,
    };
  } catch (err) {
    if (!hasFsErrorCode(err, 'ENOENT')) {
      return {
        ok: false,
        errorCode: 'INTERNAL',
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }

  const parentDir = path.dirname(targetDir);
  let parentStat: fs.BigIntStats;
  let parentRealPath: string;
  try {
    parentStat = await fs.promises.lstat(parentDir, { bigint: true });
    if (!parentStat.isDirectory() || parentStat.isSymbolicLink()) {
      return {
        ok: false,
        errorCode: 'INVALID_INPUT',
        message: options?.allowOutsideWorkdir
          ? 'dir 的父目录必须是已存在的普通目录'
          : 'dir 的父目录必须是工作目录内已存在的普通目录',
      };
    }
    parentRealPath = await realpathNative(parentDir);
    const parentHasLinkAncestor = await pathHasLinkSegment(parentDir);
    const parentOutsideWorkdir = !isPathInsideDir(realWorkdir, parentRealPath);
    if (parentHasLinkAncestor || (parentOutsideWorkdir && !options?.allowOutsideWorkdir)) {
      return {
        ok: false,
        errorCode: 'INVALID_INPUT',
        message: parentHasLinkAncestor
          ? 'dir 的父目录必须是没有链接祖先的普通目录'
          : 'dir 的父目录必须是工作目录内已存在且没有链接祖先的普通目录',
      };
    }
  } catch (err) {
    if (hasFsErrorCode(err, 'ENOENT')) {
      return {
        ok: false,
        errorCode: 'INVALID_INPUT',
        message: options?.allowOutsideWorkdir
          ? 'dir 的父目录必须先创建'
          : 'dir 的父目录必须先创建，并且必须位于当前工作目录内',
      };
    }
    return {
      ok: false,
      errorCode: 'INTERNAL',
      message: err instanceof Error ? err.message : String(err),
    };
  }

  if (!options?.writeScaffold) {
    return {
      ok: false,
      errorCode: 'INTERNAL',
      message: 'Forge scaffold stable-directory capability is unavailable',
    };
  }
  const staleBeforeWrite = staleForgeGrant(options);
  if (staleBeforeWrite) return staleBeforeWrite;
  const writeResult = await options.writeScaffold({
    parentDir,
    targetName: path.basename(targetDir),
    expectedParent: { realPath: parentRealPath, dev: parentStat.dev, ino: parentStat.ino },
    files: Object.entries(files).map(([rel, content]) => ({
      path: rel,
      base64: (typeof content === 'string' ? Buffer.from(content, 'utf8') : content).toString(
        'base64',
      ),
    })),
  });
  if (!writeResult.ok) {
    return { ok: false, errorCode: writeResult.errorCode, message: writeResult.message };
  }
  return {
    ok: true,
    dir: targetDir,
    template,
    files: Object.keys(files).sort(),
    nextSteps: [
      '按 Forge 手册 §0 把已确定的入口、权限和验收条件对应到本次实现；后续修改先从会话和当前源码恢复这些决定。',
      '骨架未设置列表图标。沿用用户已选的图片、生成方案或默认符号；还没选时先给出具体推荐。用户同意后才生成插件列表图标。',
      '修改 ghost.json、main.js 和所需的 worker。按 §2 将 description 写成给用户的一句话，whenToUse 单独写真实使用场景。交付前按 §7.2 核对文案和首次使用路径。',
      '只交付 .cindy 时调用 ghost_forge_pack。用户要求安装或更新时调用 ghost_forge_install，它会校验并打包。',
      'Node 模板不允许在安装或首次运行时执行 npm install、npx 或 postinstall。',
    ],
  };
}

async function buildGhostPackage(
  dir: string,
  expectedRealDir?: string,
  options?: { authoring: true; iconPng?: Buffer },
): Promise<
  | { ok: true; buf: Buffer; manifest: GhostManifest; manifestRaw: Record<string, unknown>; navIcon?: ForgeNavIconReport }
  | Exclude<ForgePackResult, { ok: true }>
> {
  try {
    let stat: fs.Stats;
    try {
      stat = await fs.promises.stat(dir);
    } catch {
      return { ok: false, errorCode: 'DIR_NOT_FOUND', message: `目录不存在:${dir}` };
    }
    if (!stat.isDirectory()) {
      return { ok: false, errorCode: 'DIR_NOT_FOUND', message: `不是目录:${dir}` };
    }
    const realDir = await fs.promises.realpath(dir);
    if (expectedRealDir !== undefined && realDir !== expectedRealDir) {
      return {
        ok: false,
        errorCode: 'MANIFEST_INVALID',
        message: '插件目录在打包前被替换(实际规范路径与调用方校验过的不一致)',
      };
    }

    let manifestRaw: unknown;
    let manifestBytes: Buffer;
    let manifestUnixPermissions: number;
    try {
      const read = await readBoundedFileNoFollowWithStat(
        path.join(realDir, GHOST_MANIFEST_FILE),
        GHOST_MANIFEST_MAX_BYTES,
        { containWithin: realDir },
      );
      if (read === null) {
        return {
          ok: false,
          errorCode: 'MANIFEST_INVALID',
          message: `${GHOST_MANIFEST_FILE} 不是普通文件或超过 ${GHOST_MANIFEST_MAX_BYTES} 字节上限`,
        };
      }
      manifestBytes = read.bytes;
      manifestUnixPermissions = unixRegularFilePermissionsForArchive(read.stat.mode);
      manifestRaw = JSON.parse(manifestBytes.toString('utf-8'));
    } catch (err) {
      return {
        ok: false,
        errorCode: 'MANIFEST_INVALID',
        message: `${GHOST_MANIFEST_FILE} 缺失或不是合法 JSON:${err instanceof Error ? err.message : String(err)}`,
      };
    }
    const iconPng = options?.iconPng;
    if (iconPng !== undefined) {
      if (iconPng.byteLength === 0 || iconPng.byteLength > GHOST_ICON_PORTABLE_MAX_BYTES) {
        return {
          ok: false,
          errorCode: 'TOO_LARGE',
          message: `AI 图标体积必须在 1–${GHOST_ICON_PORTABLE_MAX_BYTES} 字节之间`,
        };
      }
      if (typeof manifestRaw === 'object' && manifestRaw !== null && !Array.isArray(manifestRaw)) {
        manifestRaw = { ...manifestRaw, icon: FORGE_AI_ICON_PATH };
        manifestBytes = Buffer.from(`${JSON.stringify(manifestRaw)}\n`, 'utf-8');
      }
    }
    const reservedNamespace = authorDeclaredNamespaceReason(manifestRaw);
    if (reservedNamespace) {
      return { ok: false, errorCode: 'MANIFEST_INVALID', message: `清单不合格:${reservedNamespace}` };
    }
    if (options?.authoring && manifestRaw && typeof manifestRaw === 'object' && 'mainView' in manifestRaw) {
      if (hasInvalidGhostNavIcon(manifestRaw)) {
        return { ok: false, errorCode: 'MANIFEST_INVALID', message: 'mainView.navIcon 必须是包内 .svg 文件的安全相对路径' };
      }
      const view = manifestRaw.mainView;
      if (view && typeof view === 'object' && 'navIcon' in view) {
        const minimum = 'minCindyVersion' in manifestRaw ? manifestRaw.minCindyVersion : undefined;
        if (typeof minimum !== 'string' || (compareCindyVersions(minimum, '0.1.92') ?? -1) < 0) {
          return { ok: false, errorCode: 'MANIFEST_INVALID', message: '声明 mainView.navIcon 时，请设置 minCindyVersion 为 0.1.92 或更高版本' };
        }
      }
    }
    if (manifestRaw && typeof manifestRaw === 'object' && !Array.isArray(manifestRaw) &&
        'mcpApps' in manifestRaw && manifestRaw.mcpApps && typeof manifestRaw.mcpApps === 'object' &&
        'ui' in manifestRaw.mcpApps &&
        !('minCindyVersion' in manifestRaw)) {
      manifestRaw = { ...manifestRaw, minCindyVersion: PLUGIN_UI_MIN_CINDY_VERSION };
      manifestBytes = Buffer.from(`${JSON.stringify(manifestRaw)}\n`, 'utf8');
    }
    const v = validateGhostManifest(manifestRaw);
    if (!v.ok) {
      return { ok: false, errorCode: 'MANIFEST_INVALID', message: `清单不合格:${v.reason}` };
    }
    const brokerPortIssue = brokerRedirectPortDeclarationIssue(v.manifest);
    if (brokerPortIssue) {
      return { ok: false, errorCode: 'MANIFEST_INVALID', message: `清单不合格:${brokerPortIssue}` };
    }
    if (manifestBytes.byteLength > GHOST_INSTALL_MANIFEST_MAX_BYTES) {
      return {
        ok: false,
        errorCode: 'MANIFEST_INVALID',
        message: `${GHOST_MANIFEST_FILE} 合成后超过安装器 ${GHOST_INSTALL_MANIFEST_MAX_BYTES} 字节上限`,
      };
    }
    const manifest = v.manifest;
    if (pluginHasToolUi(manifest) && (!manifest.minCindyVersion ||
        (compareCindyVersions(manifest.minCindyVersion, PLUGIN_UI_MIN_CINDY_VERSION) ?? -1) < 0))
      return { ok: false, errorCode: 'MANIFEST_INVALID', message: `交互页面要求 minCindyVersion >= ${PLUGIN_UI_MIN_CINDY_VERSION}` };

    const localeValidation = validateGhostLocaleResourcesInDirectory(dir, manifest);
    if (!localeValidation.ok) {
      return {
        ok: false,
        errorCode: 'MANIFEST_INVALID',
        message: localeValidation.reason,
      };
    }

    const uiFiles = new Set((getPluginToolUi(manifest)?.resources ?? []).map(resource => resource.file));
    const mustExist: string[] = [...uiFiles];
    if (manifest.entry) mustExist.push(manifest.entry);
    if (manifest.node?.entry) {
      mustExist.push(manifest.node.entry, ...(manifest.node.entries ?? []));
    }
    if (manifest.panel?.html) mustExist.push(manifest.panel.html);
    const navIconPath = options?.authoring ? manifest.mainView?.navIcon : undefined;
    if (navIconPath) mustExist.push(navIconPath);
    if (manifest.mainView?.html) mustExist.push(manifest.mainView.html);
    if (manifest.taskView?.html) mustExist.push(manifest.taskView.html);
    if (manifest.settingsHtml) mustExist.push(manifest.settingsHtml);
    for (const item of manifest.skill?.items ?? []) mustExist.push(`${item.dir}/SKILL.md`);
    if (iconPng === undefined && manifest.icon) mustExist.push(manifest.icon);
    for (const rel of mustExist) {
      try {
        const st = await fs.promises.lstat(path.join(dir, rel));
        if (!st.isFile()) throw new Error('not a file');
        if (uiFiles.has(rel) && st.size > MCP_APPS_MAX_BYTES) {
          return { ok: false, errorCode: 'MANIFEST_INVALID', message: `交互页面 ${rel} 超过 ${MCP_APPS_MAX_BYTES} 字节上限` };
        }
        if (options?.authoring && iconPng === undefined && manifest.icon === rel) {
          if (st.size <= 0) {
            return {
              ok: false,
              errorCode: 'MANIFEST_INVALID',
              message: `图标 ${rel} 不能为空文件`,
            };
          }
          if (st.size > GHOST_ICON_PORTABLE_MAX_BYTES) {
            return {
              ok: false,
              errorCode: 'TOO_LARGE',
              message: `图标 ${rel} 体积 ${st.size} 字节超过跨端上限(${GHOST_ICON_PORTABLE_MAX_BYTES} 字节 / 180 KiB，超限图标在旧版手机端会回退为默认图标)，请压缩或缩放至 256×256–512×512 PNG/WebP 后重试`,
            };
          }
        }
      } catch {
        return { ok: false, errorCode: 'ENTRY_MISSING', message: `清单声明的文件不存在:${rel}` };
      }
    }

    const readmeProblem = await checkGhostReadmeForPack(dir, manifest);
    if (readmeProblem) {
      return { ok: false, errorCode: 'MANIFEST_INVALID', message: readmeProblem };
    }

    for (const item of manifest.skill?.items ?? []) {
      const skillMdPath = path.join(dir, ...item.dir.split('/'), 'SKILL.md');
      let content: string;
      try {
        const bytes = await readBoundedFileNoFollow(skillMdPath, GHOST_SKILL_MD_MAX_BYTES, {
          containWithin: realDir,
        });
        if (bytes === null) {
          return {
            ok: false,
            errorCode: 'MANIFEST_INVALID',
            message: `${item.dir}/SKILL.md 不是普通文件或超过 ${GHOST_SKILL_MD_MAX_BYTES} 字节上限`,
          };
        }
        content = bytes.toString('utf-8');
      } catch (err) {
        return {
          ok: false,
          errorCode: 'ENTRY_MISSING',
          message: `读取 ${item.dir}/SKILL.md 失败:${err instanceof Error ? err.message : String(err)}`,
        };
      }
      const consistencyError = checkSkillMdConsistency(content, item);
      if (consistencyError) {
        return {
          ok: false,
          errorCode: 'MANIFEST_INVALID',
          message: `skill 条目 ${item.dir}:${consistencyError}`,
        };
      }
    }

    const manualFileSnapshots = new Map<string, { bytes: Buffer; unixPermissions: number }>();
    for (const item of manifest.manual?.items ?? []) {
      const unitRoot = path.join(dir, ...item.dir.split('/'));
      const validateManualDir = async (
        currentDir: string,
        relativeDir: string,
        preloadedEntries?: fs.Dirent[],
      ): Promise<Exclude<ForgePackResult, { ok: true }> | null> => {
        let entries: fs.Dirent[];
        if (preloadedEntries) {
          entries = preloadedEntries;
        } else {
          try {
            entries = await fs.promises.readdir(currentDir, { withFileTypes: true });
          } catch {
            return {
              ok: false,
              errorCode: 'ENTRY_MISSING',
              message: `读取手册目录失败:${item.dir}${relativeDir ? `/${relativeDir}` : ''}`,
            };
          }
        }
        for (const entry of entries) {
          if (shouldSkip(entry.name)) continue;
          const relativePath = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
          const logicalPath = `${item.dir}/${relativePath}`;
          const absolutePath = path.join(currentDir, entry.name);
          if (entry.isSymbolicLink() || (!entry.isDirectory() && !entry.isFile())) {
            return {
              ok: false,
              errorCode: 'MANIFEST_INVALID',
              message: `manual 单元只允许普通 Markdown 文件:${logicalPath}`,
            };
          }
          if (entry.isDirectory()) {
            if (ghostManualLogicalPathForEntry(item.name, relativePath, 'directory') === null) {
              return {
                ok: false,
                errorCode: 'MANIFEST_INVALID',
                message: `manual 目录无法形成合法 ghost_manual 路径:${logicalPath}`,
              };
            }
            const nestedError = await validateManualDir(absolutePath, relativePath);
            if (nestedError) return nestedError;
            continue;
          }
          if (ghostManualLogicalPathForEntry(item.name, relativePath, 'file') === null) {
            return {
              ok: false,
              errorCode: 'MANIFEST_INVALID',
              message: `manual 文件无法形成合法 ghost_manual Markdown 路径:${logicalPath}`,
            };
          }
          if (manualFileSnapshots.has(logicalPath)) continue;
          let read;
          try {
            read = await readBoundedFileNoFollowWithStat(absolutePath, GHOST_MANUAL_MD_MAX_BYTES, {
              containWithin: realDir,
              verifyContentStability: true,
            });
          } catch {
            return {
              ok: false,
              errorCode: 'MANIFEST_INVALID',
              message: `读取 manual 文件失败:${logicalPath}`,
            };
          }
          if (read === null) {
            return {
              ok: false,
              errorCode: 'MANIFEST_INVALID',
              message: `${logicalPath} 不是普通文件或超过 ${GHOST_MANUAL_MD_MAX_BYTES} 字节上限`,
            };
          }
          const decoded = decodeGhostManualMarkdown(read.bytes);
          if (!decoded.ok) {
            return {
              ok: false,
              errorCode: 'MANIFEST_INVALID',
              message: `manual 文件不合格(${logicalPath}):${decoded.reason}`,
            };
          }
          manualFileSnapshots.set(logicalPath, {
            bytes: read.bytes,
            unixPermissions: unixRegularFilePermissionsForArchive(read.stat.mode),
          });
        }
        return null;
      };
      let rootEntries: fs.Dirent[];
      try {
        rootEntries = await fs.promises.readdir(unitRoot, { withFileTypes: true });
      } catch {
        return {
          ok: false,
          errorCode: 'ENTRY_MISSING',
          message: `读取手册目录失败:${item.dir}`,
        };
      }
      const manualEntry = rootEntries.find((entry) => entry.name === GHOST_MANUAL_ENTRY_FILE);
      if (!manualEntry?.isFile() || manualEntry.isSymbolicLink()) {
        return {
          ok: false,
          errorCode: 'ENTRY_MISSING',
          message: `清单声明的文件不存在:${item.dir}/${GHOST_MANUAL_ENTRY_FILE}`,
        };
      }
      const manualError = await validateManualDir(unitRoot, '', rootEntries);
      if (manualError) return manualError;
    }

    const files: Array<{ rel: string; abs: string }> = [];
    let totalBytes = 0;
    const maxFiles = manifest.node ? MAX_NODE_FILES : MAX_BASIC_FILES;
    const maxTotalBytes = manifest.node ? MAX_NODE_TOTAL_BYTES : MAX_BASIC_TOTAL_BYTES;
    const seenPackPaths = new Set<string>();
    const requiredPackPaths = new Set(mustExist.map((entry) => entry.toLowerCase()));
    const walk = async (
      cur: string,
      relBase: string,
    ): Promise<Exclude<ForgePackResult, { ok: true }> | null> => {
      const entries = await fs.promises.readdir(cur, { withFileTypes: true });
      for (const e of entries) {
        if (shouldSkip(e.name)) continue;
        const abs = path.join(cur, e.name);
        const rel = relBase ? `${relBase}/${e.name}` : e.name;
        const foldedRel = rel.toLowerCase();
        if (seenPackPaths.has(foldedRel)) {
          return {
            ok: false,
            errorCode: 'MANIFEST_INVALID',
            message: `源码目录含大小写折叠后重复的路径:${rel}`,
          };
        }
        seenPackPaths.add(foldedRel);
        let st: fs.Stats;
        try {
          st = await fs.promises.lstat(abs);
        } catch {
          if (requiredPackPaths.has(foldedRel)) {
            return {
              ok: false,
              errorCode: 'ENTRY_MISSING',
              message: `清单声明的文件不存在:${rel}`,
            };
          }
          continue;
        }
        if (st.isSymbolicLink()) {
          if (requiredPackPaths.has(foldedRel)) {
            return {
              ok: false,
              errorCode: 'ENTRY_MISSING',
              message: `清单声明的文件是链接,不可打包:${rel}`,
            };
          }
          continue;
        }
        if (st.isDirectory()) {
          let realCur: string;
          try {
            realCur = await realpathNative(abs);
          } catch {
            continue;
          }
          if (!isPathInsideDir(realDir, realCur)) {
            return {
              ok: false,
              errorCode: 'SOURCE_OUTSIDE_WORKDIR',
              message: `源码子目录在打包期被替换为指向根外的链接:${rel}`,
            };
          }
          const bad = await walk(abs, rel);
          if (bad) return bad;
        } else if (st.isFile()) {
          files.push({ rel, abs });
          totalBytes += (await fs.promises.stat(abs)).size;
          if (files.length > maxFiles) {
            return { ok: false, errorCode: 'TOO_LARGE', message: `文件过多(上限 ${maxFiles} 个)` };
          }
          if (totalBytes > maxTotalBytes) {
            return {
              ok: false,
              errorCode: 'TOO_LARGE',
              message: `总体积超上限(${maxTotalBytes} 字节)`,
            };
          }
        } else if (requiredPackPaths.has(foldedRel)) {
          return {
            ok: false,
            errorCode: 'ENTRY_MISSING',
            message: `清单声明的文件不是普通文件:${rel}`,
          };
        }
      }
      return null;
    };
    const tooLarge = await walk(dir, '');
    if (tooLarge) return tooLarge;
    const collectedPackPaths = new Set(files.map((file) => file.rel));
    const omittedRequiredPath = mustExist.find(
      (requiredPath) => !collectedPackPaths.has(requiredPath),
    );
    if (omittedRequiredPath) {
      return {
        ok: false,
        errorCode: 'ENTRY_MISSING',
        message: `清单声明的文件未进入打包内容:${omittedRequiredPath}`,
      };
    }
    if (manifest.manual !== undefined) {
      const isWithinManualUnit = (rel: string): boolean =>
        manifest.manual!.items.some((item) => rel.startsWith(`${item.dir}/`));
      const packedManualPaths = new Set(
        files.filter((file) => isWithinManualUnit(file.rel)).map((file) => file.rel),
      );
      const changedManualPath =
        [...packedManualPaths].find((rel) => !manualFileSnapshots.has(rel)) ??
        [...manualFileSnapshots.keys()].find((rel) => !packedManualPaths.has(rel));
      if (changedManualPath !== undefined) {
        return {
          ok: false,
          errorCode: 'MANIFEST_INVALID',
          message: `manual 目录在打包期间发生变化:${changedManualPath}`,
        };
      }
    }
    const signatureEntry = files.find((file) => file.rel === GHOST_SIGNATURE_FILE);
    if (iconPng !== undefined && signatureEntry) {
      return {
        ok: false,
        errorCode: 'MANIFEST_INVALID',
        message:
          '已签名插件不能使用 AI 图标覆盖；请保留原图标，或先修改源码图标再由正式发布流水线重新签名',
      };
    }
    const foldedAiIconPath = FORGE_AI_ICON_PATH.toLowerCase();
    const iconSourceEntry = files.find((file) => file.rel.toLowerCase() === foldedAiIconPath);
    const iconPathOccupiedByDirectory = [...seenPackPaths].some(
      (rel) => rel === foldedAiIconPath || rel.startsWith(`${foldedAiIconPath}/`),
    );
    if (iconPng !== undefined && iconPathOccupiedByDirectory && !iconSourceEntry) {
      return {
        ok: false,
        errorCode: 'MANIFEST_INVALID',
        message: `AI 图标目标路径已被源码目录占用:${FORGE_AI_ICON_PATH}`,
      };
    }
    if (iconPng !== undefined && iconSourceEntry && iconSourceEntry.rel !== FORGE_AI_ICON_PATH) {
      return {
        ok: false,
        errorCode: 'MANIFEST_INVALID',
        message: `AI 图标目标路径与源码中的大小写冲突:${iconSourceEntry.rel}`,
      };
    }
    if (iconPng !== undefined && !iconSourceEntry && files.length + 1 > maxFiles) {
      return { ok: false, errorCode: 'TOO_LARGE', message: `文件过多(上限 ${maxFiles} 个)` };
    }

    const zip = new JSZip();
    const zipFileOptions = { createFolders: false, ...(options?.authoring ? { date: FORGE_ZIP_ENTRY_DATE } : {}) };
    let packedBytes = 0;
    let navIcon: ForgeNavIconReport | undefined;
    for (const f of files) {
      let content: Buffer;
      let unixPermissions: number;
      if (f.rel === GHOST_MANIFEST_FILE) {
        content = manifestBytes;
        unixPermissions = manifestUnixPermissions;
      } else if (iconPng !== undefined && f.rel === FORGE_AI_ICON_PATH) {
        content = iconPng;
        unixPermissions = ARCHIVE_REGULAR_0644;
      } else if (manualFileSnapshots.has(f.rel)) {
        const snapshot = manualFileSnapshots.get(f.rel)!;
        content = snapshot.bytes;
        unixPermissions = snapshot.unixPermissions;
      } else {
        let read: Awaited<ReturnType<typeof readBoundedFileNoFollowWithStat>>;
        try {
          read = await readBoundedFileNoFollowWithStat(f.abs, maxTotalBytes - packedBytes, {
            containWithin: realDir,
          });
        } catch {
          read = null;
        }
        if (read === null) {
          return {
            ok: false,
            errorCode: 'TOO_LARGE',
            message: `文件在打包期间被并发改动或超出剩余体积预算:${f.rel}`,
          };
        }
        content = read.bytes;
        unixPermissions = unixRegularFilePermissionsForArchive(read.stat.mode);
        if (options?.authoring && iconPng === undefined && f.rel === manifest.icon) {
          if (content.byteLength === 0) {
            return {
              ok: false,
              errorCode: 'MANIFEST_INVALID',
              message: `图标 ${f.rel} 不能为空文件`,
            };
          }
          if (content.byteLength > GHOST_ICON_PORTABLE_MAX_BYTES) {
            return {
              ok: false,
              errorCode: 'TOO_LARGE',
              message: `图标 ${f.rel} 体积 ${content.byteLength} 字节超过跨端上限(${GHOST_ICON_PORTABLE_MAX_BYTES} 字节 / 180 KiB，超限图标在旧版手机端会回退为默认图标)，请压缩或缩放至 256×256–512×512 PNG/WebP 后重试`,
            };
          }
        }
      }
      if (f.rel === navIconPath) {
        const cleaned = sanitizeNavIconFile(content, navIconPath);
        if (!cleaned.ok) return { ok: false, errorCode: 'MANIFEST_INVALID', message: navIconPath + '：' + cleaned.reason, navIcon: { ...cleaned, file: navIconPath } };
        const keepSigned = signatureEntry !== undefined && !content.equals(Buffer.from(cleaned.svg));
        if (!signatureEntry) content = Buffer.from(cleaned.svg);
        navIcon = {
          changes: keepSigned ? [...cleaned.changes, '插件已签名，包里保留原文件，安装后会自动清洗再显示'] : cleaned.changes,
          warnings: cleaned.warnings,
        };
      }
      packedBytes += content.byteLength;
      if (packedBytes > maxTotalBytes) {
        return {
          ok: false,
          errorCode: 'TOO_LARGE',
          message: `总体积超上限(${maxTotalBytes} 字节)`,
        };
      }
      zip.file(f.rel, content, { ...zipFileOptions, unixPermissions });
    }
    if (iconPng !== undefined && !iconSourceEntry) {
      packedBytes += iconPng.byteLength;
      if (packedBytes > maxTotalBytes) {
        return {
          ok: false,
          errorCode: 'TOO_LARGE',
          message: `总体积超上限(${maxTotalBytes} 字节)`,
        };
      }
      zip.file(FORGE_AI_ICON_PATH, iconPng, {
        ...zipFileOptions,
        unixPermissions: ARCHIVE_REGULAR_0644,
      });
    }
    const buf = await zip.generateAsync({
      type: 'nodebuffer',
      compression: 'DEFLATE',
      platform: 'UNIX',
    });
    const maxCindyBytes = manifest.node ? MAX_NODE_CINDY_BYTES : MAX_BASIC_CINDY_BYTES;
    if (buf.byteLength > maxCindyBytes) {
      return {
        ok: false,
        errorCode: 'TOO_LARGE',
        message: `压缩包体积超上限(${maxCindyBytes} 字节)`,
      };
    }
    return {
      ok: true,
      buf,
      manifest,
      ...(navIcon ? { navIcon } : {}),
      manifestRaw: (manifestRaw ?? {}) as Record<string, unknown>,
    };
  } catch (err) {
    return {
      ok: false,
      errorCode: 'INTERNAL',
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function prepareForgePackage(
  dir: string,
  options?: ForgePackOptions,
): Promise<ForgePreparedResult> {
  const workdir = options?.sessionWorkdir;
  if (!workdir) {
    return {
      ok: false,
      errorCode: 'SOURCE_OUTSIDE_WORKDIR',
      message: 'Forge pack requires an active session workdir',
    };
  }
  let realWorkdir: string;
  try {
    realWorkdir = await realpathNative(path.resolve(workdir));
  } catch {
    return {
      ok: false,
      errorCode: 'SOURCE_OUTSIDE_WORKDIR',
      message: 'The current session workdir does not exist',
    };
  }
  const staleGrant = staleForgeGrant(options);
  if (staleGrant) return staleGrant;
  let realSourceDir: string;
  try {
    realSourceDir = await realpathNative(dir);
  } catch {
    return { ok: false, errorCode: 'DIR_NOT_FOUND', message: `目录不存在:${dir}` };
  }
  if (!isPathInsideDir(realWorkdir, realSourceDir)) {
    if (
      !options?.allowOutsideWorkdir
      || !options.authorizedDir
      || !isPathInsideDir(options.authorizedDir, realSourceDir)
      || !isPathInsideDir(realSourceDir, options.authorizedDir)
    ) {
      return {
        ok: false,
        errorCode: 'SOURCE_OUTSIDE_WORKDIR',
        message: 'Forge source must be inside the current session workdir',
      };
    }
  }
  for (const forbiddenRoot of options?.forbiddenRootDirs ?? []) {
    const resolvedForbiddenRoot = await resolveThroughExistingAncestor(forbiddenRoot);
    if (
      isPathInsideDir(resolvedForbiddenRoot, realSourceDir) ||
      isPathInsideDir(realSourceDir, resolvedForbiddenRoot)
    ) {
      return {
        ok: false,
        errorCode: 'SOURCE_IS_INSTALLED_PLUGIN',
        message:
          'Forge source must not be an installed Plugin or a Host-managed state directory; copy the source into the current session workdir first',
      };
    }
  }
  const built = await buildGhostPackage(
    dir,
    realSourceDir,
    { authoring: true, iconPng: options?.iconPng },
  );
  if (!built.ok) return built;
  const authoringIssue = firstGhostAuthoringIssue(built.manifestRaw);
  if (authoringIssue) {
    return { ok: false, errorCode: 'MANIFEST_INVALID', message: authoringIssue };
  }
  const { manifest, buf, navIcon } = built;
  return { ok: true, sourceDir: realSourceDir, manifest, buf, ...(navIcon ? { navIcon } : {}) };
}

export async function packGhostDir(dir: string, options?: ForgePackOptions): Promise<ForgePackResult> {
  const built = await prepareForgePackage(dir, options);
  if (!built.ok) return built;
  const cindyPath = path.join(
    built.sourceDir,
    `${built.manifest.id}-${built.manifest.version}.cindy`,
  );
  const staleBeforeWrite = staleForgeGrant(options);
  if (staleBeforeWrite) return staleBeforeWrite;
  try {
    await fs.promises.writeFile(cindyPath, built.buf);
  } catch (err) {
    return {
      ok: false,
      errorCode: 'INTERNAL',
      message: `写入打包产物失败:${err instanceof Error ? err.message : String(err)}`,
    };
  }
  return { ok: true, cindyPath, manifest: built.manifest, buf: built.buf, ...(built.navIcon ? { navIcon: built.navIcon } : {}) };
}

function firstGhostAuthoringIssue(raw: Record<string, unknown>): string | null {
  const notifyRaw = raw.notify;
  if (
    notifyRaw !== null &&
    typeof notifyRaw === 'object' &&
    !Array.isArray(notifyRaw) &&
    'badge' in (notifyRaw as Record<string, unknown>)
  ) {
    return '未读角标已改为独立能力:请把 notify.badge 删掉,改成顶层 "badge": true(并同时声明 panel)';
  }
  return null;
}

export async function packGhostDirToFile(
  dir: string,
  destPath: string,
  expectedRealDir: string,
): Promise<ForgePackResult> {
  const built = await buildGhostPackage(dir, expectedRealDir);
  if (!built.ok) return built;
  try {
    await fs.promises.writeFile(destPath, built.buf, { flag: 'wx', mode: 0o600 });
  } catch (err) {
    return {
      ok: false,
      errorCode: 'INTERNAL',
      message: `写入打包产物失败:${err instanceof Error ? err.message : String(err)}`,
    };
  }
  return { ok: true, cindyPath: destPath, manifest: built.manifest, buf: built.buf };
}

export { loadForgeGuide } from '../../shared/forgeGuide/index.js';
