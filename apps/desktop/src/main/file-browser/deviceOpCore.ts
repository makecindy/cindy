/**
 * deviceOpCore — Desktop Main 与 Node Host 共用的 `file-browser:remote-op` 核心执行体。
 *
 * 零 Electron / `*.desktop.ts` 依赖（architecture-invariants §5）：
 *   - 路径越界、symlink realpath、2MiB 帧预算 + gzip 协商、contentGz 解压炸弹上限、
 *     sharedTask 端点复核均在此单点维护。
 *   - 桌面专有能力（SSH 二跳、xdt-file:// fileUrl、OSS exportFile、dirExport、fs-watch）
 *     由 `device-op.ts` 通过端口注入；Node Host 绑定本地执行 + profileHold 写闸门。
 */

import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { gzip as gzipCb, gunzip as gunzipCb } from 'node:zlib';
import { promisify } from 'node:util';
import {
  listAllFiles,
  listDir,
  loadIgnoreMatcher,
  readFile,
  writeFile,
  createFile,
  createFolder,
  renameEntry,
  deleteEntry,
  statEntry,
  RipgrepSearcher,
  type SearchEvent,
  type SearchMatch,
} from '@cindy/file-browser-core';
import { createLogger } from '../logger.js';
import {
  remoteWorkingDirRejectionToIpcError,
  type RemoteWorkingDirCheckResult,
} from '../device-link/remote-workdir-guard.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { getDeviceLinkInvokeContext } from '../device-link/invoke-context.js';
import { sharedTaskFileOperation } from '../device-link/sharedTaskDispatch.js';
import { assertSharedTaskWorkdir } from '../device-link/sharedTaskFileAccess.js';
import { generateFileThumbnail } from './thumbnail.js';

const log = createLogger('file-browser/device-op');

/**
 * readFile 内容的 device-link 上限。量纲必须与帧限一致:relay 单帧
 * MAX_FRAME_BYTES=2MiB 按 **UTF-8 字节**判(见 @cindy/device-link client),
 * 而 content.length 是 UTF-16 码元——中文 1 字符 = 3 字节、JSON 转义(引号 /
 * 反斜杠 / 换行)还会再膨胀,按字符数预判会放行必超帧的内容(core readFile
 * 按 2MiB 字节截断,≥2MiB 的中文文件恰好全量踩中)。用 JSON.stringify 后的
 * 字节数精确覆盖两种膨胀,再给 envelope 留余量。超出回 OVERSIZE(带 stat
 * 供占位卡),不截断——半个文件比明确的"文件过大"更糟。
 */
export const DEVICE_READ_MAX_JSON_BYTES = 1_800_000;

/** content 序列化进 invoke-result 帧后是否会逼近帧限(≤2MiB 字符串一次 stringify 开销可忽略)。 */
function exceedsFrameBudget(content: string): boolean {
  return Buffer.byteLength(JSON.stringify(content), 'utf8') > DEVICE_READ_MAX_JSON_BYTES;
}

const gzipAsync = promisify(gzipCb);
const gunzipAsync = promisify(gunzipCb);

/**
 * contentGz 解压输出上限:被写入内容本受 core writeFile 的 2MiB 上限约束,
 * 给足余量后拒绝更大的解压结果——gzip 可 1000:1 膨胀,不设上限的话一个几 KB
 * 的 gzip bomb 能在被控端一次性分配到 node 默认 ~2GB,是解压炸弹向量。
 * 超限由 zlib 直接报错,走与损坏 contentGz 同一条结构化错误路径。
 */
export const CONTENT_GZ_MAX_DECODED_BYTES = 4 * 1024 * 1024;

/** searchCollect 收集上限:500 条 match × ~200B ≈ 100KB,离帧限很远。 */
export const SEARCH_COLLECT_MAX_MATCHES = 500;
export const SEARCH_COLLECT_TIMEOUT_MS = 20_000;

/**
 * Operations that never mutate the host filesystem.
 * Any op outside this set must pass `assertWriteAllowed` (e.g. Host profileHold).
 */
export const READ_ONLY_FILE_BROWSER_REMOTE_OPS: ReadonlySet<string> = new Set([
  'caps',
  'listDir',
  'readFile',
  'stat',
  'listAllFiles',
  'searchCollect',
  'thumbnail',
  'fileUrl',
  'exportFileStatus',
  'exportDirStatus',
]);

/**
 * readFile 出口的按需 gzip 编码(本地与 SSH 二跳分支共用)。
 *
 * 明文不超帧 → 原样返回(小文件不压,省 CPU 且响应形状对老控制端无歧义);
 * 超帧且控制端声明 acceptGzip → gzip+base64,编码后仍在预算内则以
 * `contentEncoding:'gzip'` 返回——CJK 大文档的可编辑上限由此从明文 JSON
 * 膨胀撞线(~1.5MB)提升到 core 读取截断上限(2MiB);编码后仍超(不可压缩
 * 内容)→ 维持 OVERSIZE 占位语义。老控制端不带 acceptGzip,永远走明文/OVERSIZE。
 */
export async function encodeReadFileResult(
  data: { relPath: string; content: string; size: number; mtimeMs: number; truncated?: boolean },
  acceptGzip: boolean | undefined,
): Promise<unknown> {
  if (!exceedsFrameBudget(data.content)) {
    return { ok: true as const, data };
  }
  if (acceptGzip === true) {
    const gzB64 = (await gzipAsync(Buffer.from(data.content, 'utf8'))).toString('base64');
    if (!exceedsFrameBudget(gzB64)) {
      return {
        ok: true as const,
        data: { ...data, content: gzB64, contentEncoding: 'gzip' as const },
      };
    }
  }
  return {
    ok: false as const,
    code: 'OVERSIZE' as const,
    stat: { relPath: data.relPath, type: 'file' as const, size: data.size, mtimeMs: data.mtimeMs },
  };
}

export interface RemoteOpArgs {
  expectedResolvedPath?: string;
  op: string;
  workdir: string;
  relPath?: string;
  fromRel?: string;
  toRel?: string;
  content?: string;
  /** writeFile 内容的 gzip+base64 形态(与 content 互斥;控制端仅在 caps 探测确认后发)。 */
  contentGz?: string;
  /** readFile:控制端声明可接受 gzip 编码返回(老被控端忽略此字段,无害)。 */
  acceptGzip?: boolean;
  hideMetaFiles?: boolean;
  includeIgnored?: boolean;
  maxEntries?: number;
  docMode?: boolean;
  /**
   * 「显示被忽略的目录」开关(控制端下发的视图偏好)。listDir 生效;
   * device-link 的 watch 不走本 op(控制端订阅 topic 触发),那边仍是
   * hideMetaFiles:true 的默认过滤 —— 打开开关后这些目录在被控端可见，
   * 但内部改动不会有实时事件(手动刷新可见)。
   */
  showIgnoredDirs?: boolean;
  cap?: number;
  query?: string;
  caseSensitive?: boolean;
  maxMatches?: number;
  transferId?: string;
  /** Optional export budget; omitted by older controllers. */
  maxBytes?: number;
  name?: unknown;
  file?: unknown;
}

/** 该 workdir 在被控端的执行位置:本地 fs、二跳到 SSH remote host,或歧义拒绝。 */
export type WorkdirExecution =
  | { kind: 'local' }
  | { kind: 'ssh'; hostId: string }
  | { kind: 'ambiguous'; reason: string }
  | { kind: 'unavailable'; reason: 'unavailable' | 'timeout' };

export interface FileBrowserRemoteOpPorts {
  checkRemoteWorkingDir: (workdir: string) => Promise<RemoteWorkingDirCheckResult>;
  getRipgrepBinaryPath: () => string;
  /** Optional write gate (e.g. Node Host profileHold). Called at entry and again before fs mutation. */
  assertWriteAllowed?: () => void;
  /** Optional owner/session freshness assertion (e.g. Node Host assertCurrent). */
  assertCurrent?: () => void;
  /** Platform-specific capabilities advertised by `caps`. Omitted flags default to false. */
  capabilities?: {
    fileRead?: boolean;
    dirExport?: boolean;
    folderAttachment?: boolean;
  };
  /** Optional SSH execution endpoint resolver (Desktop supports nested SSH; Host stays local). */
  resolveWorkdirExecution?: (
    workdir: string,
    localProbe: RemoteWorkingDirCheckResult,
  ) => Promise<WorkdirExecution>;
  /** Optional SSH remote-op executor (Desktop only). */
  executeSshOp?: (params: {
    hostId: string;
    args: RemoteOpArgs;
    writeContent: string | undefined;
    gate?: { beforeSend: () => void | Promise<void> };
  }) => Promise<unknown>;
  /** Optional Desktop-only ops; omitted on Host, which answers structured REMOTE_UNSUPPORTED. */
  fileUrl?: (workdir: string, relPath: string) => Promise<unknown>;
  exportFileStart?: (workdir: string, relPath: string, maxBytes?: number) => Promise<unknown>;
  exportFileStatus?: (transferId: string | undefined) => unknown;
  exportDirStart?: (workdir: string, relPath: string) => Promise<unknown>;
  exportDirStatus?: (transferId: string | undefined) => unknown;
}

export function badRemoteOp(message: string): { ok: false; message: string } {
  return { ok: false, message };
}

/** 本地非流式搜索:RipgrepSearcher 一次性收集(控制端拿全量,伪流式回放给 UI)。 */
function localSearchCollect(
  rgPath: string,
  q: {
    workdir: string;
    query: string;
    caseSensitive: boolean;
    maxMatches: number;
  },
): Promise<{
  matches: SearchMatch[];
  truncated: boolean;
  totalMatches: number;
  totalFiles: number;
}> {
  const searcher = new RipgrepSearcher({ rgPath, logger: log });
  const matches: SearchMatch[] = [];
  return new Promise((resolve, reject) => {
    searcher.on('event', (evt: SearchEvent) => {
      if (evt.type === 'match') {
        matches.push(evt);
      } else if (evt.type === 'end') {
        resolve({
          matches,
          truncated: evt.truncated,
          totalMatches: evt.totalMatches,
          totalFiles: evt.totalFiles,
        });
      } else {
        reject(new Error(evt.message));
      }
    });
    searcher.start(q);
  });
}

/**
 * Create the `file-browser:remote-op` handler with platform-injected ports.
 * Returns shapes identical to local IPC handlers so controller transports need zero conversion.
 */
export function createFileBrowserRemoteOpHandler(
  ports: FileBrowserRemoteOpPorts,
): (args: RemoteOpArgs) => Promise<unknown> {
  return async function handleRemoteOp(args: RemoteOpArgs): Promise<unknown> {
    ports.assertCurrent?.();
    if (!args || typeof args.op !== 'string' || typeof args.workdir !== 'string' || !args.workdir) {
      return badRemoteOp('invalid remote-op args');
    }
    // 共享任务访客:只放行本任务工作目录内的读写(与房主一致);导出类长任务仍只给
    // 同账号控制端。workdir 必须与本机记录的任务目录一致,先于任何 fs 访问校验。
    const sharedTask = getDeviceLinkInvokeContext()?.sharedTask;
    const sharedTaskOperation = sharedTask ? sharedTaskFileOperation(args.op) : null;
    if (sharedTask && !sharedTaskOperation) return badRemoteOp('REMOTE_UNSUPPORTED');
    const sharedTaskEndpoint =
      sharedTask && sharedTaskOperation && args.op !== 'caps'
        ? await assertSharedTaskWorkdir(sharedTask, args.workdir, sharedTaskOperation)
        : null;
    // 能力探测:与 workdir 无关、零 fs 访问,放在 guard 之前。老被控端没有
    // 这个分支,会走到 default 返回 `unknown op: caps`——控制端把它当确定性
    // 的"能力全无"信号(见 fileBrowserTransport 的 caps 缓存)。
    if (args.op === 'caps') {
      const caps = ports.capabilities;
      return {
        ok: true as const,
        gzip: true as const,
        showIgnoredDirs: true as const,
        completeDirectoryListing: true as const,
        fileRead: caps?.fileRead === true,
        dirExport: caps?.dirExport === true,
        folderAttachment: caps?.folderAttachment === true && !sharedTask,
      };
    }

    const isReadOnlyOp = READ_ONLY_FILE_BROWSER_REMOTE_OPS.has(args.op);
    if (!isReadOnlyOp) ports.assertWriteAllowed?.();

    const guardResult = await ports.checkRemoteWorkingDir(args.workdir);
    ports.assertCurrent?.();
    if (!guardResult.allowed && guardResult.reason === 'invalid') {
      const rejection = remoteWorkingDirRejectionToIpcError(guardResult.reason);
      throwIpcError(rejection.code, rejection.message);
    }

    // 共享访客已从任务记录拿到权威端点,直接按它选择本地或 SSH 执行;只有同账号
    // 请求才按路径反查全部会话(同一路径在本地与其它 SSH 会话并存时不误判歧义)。
    const exec: WorkdirExecution = sharedTaskEndpoint
      ? sharedTaskEndpoint.remoteHostId
        ? { kind: 'ssh', hostId: sharedTaskEndpoint.remoteHostId }
        : { kind: 'local' }
      : ports.resolveWorkdirExecution
        ? await ports.resolveWorkdirExecution(args.workdir, guardResult)
        : !guardResult.allowed &&
            (guardResult.reason === 'timeout' || guardResult.reason === 'unavailable')
          ? { kind: 'unavailable', reason: guardResult.reason }
          : { kind: 'local' };
    const workdir = args.workdir;

    if (exec.kind === 'unavailable') {
      const rejection = remoteWorkingDirRejectionToIpcError(exec.reason);
      throwIpcError(rejection.code, rejection.message);
    }
    if (exec.kind === 'ambiguous') {
      // 端点不确定时执行任何读写都可能落在错误机器上,显式失败最安全。
      // 详细归属只写本机日志,避免把 SSH host ID 等内部路由信息带回控制端。
      log.warn('remote-op workdir endpoint ambiguous', {
        op: args.op,
        workdir,
        reason: exec.reason,
      });
      throwIpcError('INVALID_PARAMS', 'Remote working directory endpoint is ambiguous.');
    }
    if (exec.kind === 'local' && !guardResult.allowed) {
      log.warn('remote-op workdir rejected by guard', {
        op: args.op,
        workdir: args.workdir,
        reason: guardResult.reason,
      });
      // throw(而非 resolve {ok:false}):经 invoke error 信封让 renderer 侧
      // reject,命中既有 catch/loadError 通路——listDir/stat 等成功形状不是
      // {ok} 的 op,resolve 错误对象会被当数据用(坏渲染且无错误提示),与
      // SSH 通道(throwRemoteFsIpcError 抛出)行为对齐。
      const rejection = remoteWorkingDirRejectionToIpcError(guardResult.reason);
      throwIpcError(rejection.code, rejection.message);
    }

    // 先完成目录授权和执行端点判定,再处理可能昂贵的压缩输入。解码后的明文
    // 同时供本地与 SSH 二跳分支使用;失败时不落任何写操作。
    let writeContent = args.content;
    if (typeof args.contentGz === 'string') {
      try {
        writeContent = (
          await gunzipAsync(Buffer.from(args.contentGz, 'base64'), {
            maxOutputLength: CONTENT_GZ_MAX_DECODED_BYTES,
          })
        ).toString('utf8');
      } catch (err) {
        log.warn('remote-op contentGz decode failed', { op: args.op, error: String(err) });
        return badRemoteOp('invalid contentGz');
      }
    }

    ports.assertCurrent?.();
    if (!isReadOnlyOp) ports.assertWriteAllowed?.();

    if (sharedTask && sharedTaskEndpoint) {
      // 上面的 guard / 端点判定 / 解压都是 await 边界:房主可能已撤权或移动任务目录。
      // 落盘或读出前按最新任务记录重新绑定目录与端点(内含成员资格复核)。
      const current = await assertSharedTaskWorkdir(sharedTask, args.workdir, sharedTaskOperation!);
      // exec 取自请求开始时的任务端点;任务中途换了端点则拒绝,不落到旧端点。
      if (current.remoteHostId !== sharedTaskEndpoint.remoteHostId)
        throw new Error('[PERMISSION_DENIED] Shared task working directory endpoint mismatch');
    }

    // —— SSH 二跳:由桌面通过端口注入 ——
    if (exec.kind === 'ssh') {
      if (!ports.executeSshOp) {
        const rejection = remoteWorkingDirRejectionToIpcError('unavailable');
        throwIpcError(rejection.code, rejection.message);
      }
      const hostId = exec.hostId;
      const gate =
        sharedTask && sharedTaskEndpoint
          ? {
              beforeSend: async () => {
                const latest = await assertSharedTaskWorkdir(
                  sharedTask,
                  args.workdir,
                  sharedTaskOperation!,
                );
                if (latest.remoteHostId !== hostId)
                  throw new Error(
                    '[PERMISSION_DENIED] Shared task working directory endpoint mismatch',
                  );
              },
            }
          : undefined;
      const result = await ports.executeSshOp({ hostId, args, writeContent, gate });
      ports.assertCurrent?.();
      return result;
    }

    // —— 本地执行(被控端自身 fs)——
    const result = await executeLocalOp(ports, args, workdir, writeContent);
    ports.assertCurrent?.();
    return result;
  };
}

async function executeLocalOp(
  ports: FileBrowserRemoteOpPorts,
  args: RemoteOpArgs,
  workdir: string,
  writeContent: string | undefined,
): Promise<unknown> {
  switch (args.op) {
    case 'fileUrl': {
      if (!ports.fileUrl) return badRemoteOp('REMOTE_UNSUPPORTED');
      return ports.fileUrl(workdir, args.relPath ?? '');
    }
    case 'listDir': {
      // includeIgnored 是完全绕过展示过滤(手机 HTML 快照枚举用);
      // showIgnoredDirs 只放行可放行层(依赖 / 构建产物 / 缓存),VCS / OS 垃圾仍隐藏。
      const matcher =
        args.includeIgnored === true
          ? null
          : await loadIgnoreMatcher(workdir, {
              hideMetaFiles: args.hideMetaFiles ?? true,
              honorVcsIgnore: false,
              showIgnoredDirs: args.showIgnoredDirs === true,
            });
      return listDir(workdir, args.relPath ?? '', matcher, {
        docMode: args.includeIgnored === true ? false : args.docMode,
        maxEntries: args.maxEntries,
      });
    }
    case 'readFile': {
      try {
        const data = await readFile(workdir, args.relPath ?? '');
        return await encodeReadFileResult(data, args.acceptGzip);
      } catch (err) {
        const code = (err as Error & { code?: string }).code;
        if (code === 'BINARY_FILE') return { ok: false as const, code: 'BINARY_FILE' as const };
        return { ok: false as const, code: 'READ_FAILED' as const, message: String(err) };
      }
    }
    case 'stat':
      return statEntry(workdir, args.relPath ?? '');
    case 'writeFile': {
      try {
        const r = await writeFile(
          workdir,
          args.relPath ?? '',
          writeContent ?? '',
          args.expectedResolvedPath,
        );
        return { ok: true as const, ...r };
      } catch (err) {
        return badRemoteOp(String(err));
      }
    }
    case 'createFile': {
      try {
        return { ok: true as const, stat: await createFile(workdir, args.relPath ?? '') };
      } catch (err) {
        return badRemoteOp(String(err));
      }
    }
    case 'createFolder': {
      try {
        return { ok: true as const, stat: await createFolder(workdir, args.relPath ?? '') };
      } catch (err) {
        return badRemoteOp(String(err));
      }
    }
    case 'renameEntry': {
      try {
        return {
          ok: true as const,
          stat: await renameEntry(workdir, args.fromRel ?? '', args.toRel ?? ''),
        };
      } catch (err) {
        return badRemoteOp(String(err));
      }
    }
    case 'deleteEntry': {
      try {
        await deleteEntry(workdir, args.relPath ?? '');
        return { ok: true as const };
      } catch (err) {
        return badRemoteOp(String(err));
      }
    }
    case 'listAllFiles': {
      try {
        return await listAllFiles({
          workdir,
          rgPath: ports.getRipgrepBinaryPath(),
          cap: args.cap,
        });
      } catch (err) {
        return { files: [] as string[], truncated: false, elapsedMs: 0, error: String(err) };
      }
    }
    case 'exportFileStart': {
      if (!ports.exportFileStart) return badRemoteOp('REMOTE_UNSUPPORTED');
      return ports.exportFileStart(workdir, args.relPath ?? '', args.maxBytes);
    }
    case 'exportFileStatus': {
      if (!ports.exportFileStatus) return badRemoteOp('REMOTE_UNSUPPORTED');
      return ports.exportFileStatus(args.transferId);
    }
    case 'exportDirStart': {
      if (!ports.exportDirStart) return badRemoteOp('REMOTE_UNSUPPORTED');
      return ports.exportDirStart(workdir, args.relPath ?? '');
    }
    case 'exportDirStatus': {
      if (!ports.exportDirStatus) return badRemoteOp('REMOTE_UNSUPPORTED');
      return ports.exportDirStatus(args.transferId);
    }
    case 'searchCollect':
      return localSearchCollect(ports.getRipgrepBinaryPath(), {
        workdir,
        query: args.query ?? '',
        caseSensitive: args.caseSensitive === true,
        maxMatches: Math.min(
          args.maxMatches ?? SEARCH_COLLECT_MAX_MATCHES,
          SEARCH_COLLECT_MAX_MATCHES,
        ),
      });
    case 'thumbnail': {
      // 图片缩略图(手机网格视图):路径安全与 exportFileStart 同源
      // (statEntry 越界断言 + realpath 挡 symlink 逃逸),缩放失败一律
      // 结构化返回,由控制端静默回退类型占位图。
      try {
        const relPath = args.relPath ?? '';
        const st = await statEntry(workdir, relPath);
        if (st.type !== 'file')
          return { ok: false as const, code: 'THUMB_FAILED' as const, message: 'not a file' };
        const abs = path.resolve(workdir, relPath);
        const realAbs = await fsp.realpath(abs);
        const realRoot = await fsp.realpath(workdir);
        if (realAbs !== realRoot && !realAbs.startsWith(realRoot + path.sep)) {
          return badRemoteOp(`path escapes workdir: ${relPath}`);
        }
        const thumb = await generateFileThumbnail(realAbs);
        if (!thumb.ok) return thumb;
        return { ...thumb, size: st.size, mtimeMs: st.mtimeMs };
      } catch (err) {
        return { ok: false as const, code: 'THUMB_FAILED' as const, message: String(err) };
      }
    }
    default:
      return badRemoteOp(`unknown op: ${args.op}`);
  }
}
