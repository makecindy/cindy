import { constants, promises as fs } from 'node:fs';
import path from 'node:path';
import { authorizedSessionPathStillBound, type SessionPathAuthorization } from '@cindy/mcps';
import { getSensitiveMediaBlocklist, isPathAllowedAgainst } from '../filePathPolicy.js';
import { toolFileUrl } from '@cindy/maker-shared/payload-summary';

export type StatDeliveryRemote = (host: string, workdir: string, relPath: string) => Promise<{ type: string; size: number }>;

interface DeliveryContext {
  workingDir: string;
  sessionId?: string;
  remoteHostId?: string | null;
  isCurrent(): boolean;
  authorize(target: string): Promise<SessionPathAuthorization>;
  statRemote?: StatDeliveryRemote;
}

const blocked = /^(?:[\\/]{2}|[\\/]\?\?[\\/])|[\0\r\n]|(?:^|[\\/])(?:\.env(?:\.[^\\/]*)?|\.ssh|\.gnupg|\.aws|\.kube|\.azure|\.docker|\.netrc|\.npmrc|\.git-credentials|Keychains|id_rsa|id_ed25519)(?:[\\/]|$)/i;
const outside = (relative: string) => /^(?:\.\.(?:[\\/]|$)|[\\/]|[A-Za-z]:)/.test(relative);
const failure = (message: string) => ({ ok: false as const, errorCode: 'DELIVERY_FAILED', message });

export function deliveryReference(target: string, size: number, title?: string) {
  return { url: toolFileUrl(target), size, ...(title?.trim() ? { title: title.trim() } : {}) };
}

async function checkLocalFile(input: string, ctx: DeliveryContext, checks: Array<() => boolean>) {
  const candidate = path.resolve(ctx.workingDir, input);
  const allowed = (value: string) => !blocked.test(value) && isPathAllowedAgainst(value, getSensitiveMediaBlocklist());
  if (!allowed(candidate)) return failure('不能交付敏感文件。');
  const target = await fs.realpath(candidate);
  if (!allowed(target)) return failure('不能交付敏感文件。');
  const root = await fs.realpath(ctx.workingDir);
  if (outside(path.relative(root, target))) {
    if (!ctx.isCurrent()) return failure('任务权限已改变。');
    const grant = await ctx.authorize(target);
    if (!grant.allowed) return failure(grant.reason);
    if (grant.isCurrent) checks.push(grant.isCurrent);
  }
  if (!checks.every(check => check()) || !await authorizedSessionPathStillBound(root, target)) return failure('任务或文件路径已改变。');
  const before = await fs.lstat(target, { bigint: true });
  if (!before.isFile()) return failure('请选择普通文件。');
  const handle = await fs.open(target, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n || before.dev !== stat.dev || before.ino !== stat.ino || await fs.realpath(candidate) !== target) {
      return failure('文件已改变，请重试。');
    }
    const stillCurrent = async () => {
      if (await fs.realpath(candidate) !== target || !await authorizedSessionPathStillBound(root, target)) return false;
      const now = await fs.lstat(target, { bigint: true });
      return now.isFile() && now.nlink === 1n && now.dev === stat.dev && now.ino === stat.ino
        && now.size === stat.size && now.mtimeNs === stat.mtimeNs && now.ctimeNs === stat.ctimeNs;
    };
    return { ok: true as const, target, size: Number(stat.size), stillCurrent };
  } finally {
    await handle.close();
  }
}

async function checkRemoteFile(input: string, ctx: DeliveryContext, host: string) {
  const target = path.posix.resolve(ctx.workingDir, input);
  const rel = path.posix.relative(ctx.workingDir, target);
  if (!ctx.sessionId || !rel || outside(rel) || blocked.test(target) || !ctx.statRemote || !ctx.workingDir.startsWith('/')) {
    return failure('请选择当前 SSH 工作目录中的文件。');
  }
  const stat = await ctx.statRemote(host, ctx.workingDir, rel);
  if (stat.type !== 'file') return failure('请选择普通文件。');
  return { ok: true as const, target, size: stat.size, stillCurrent: undefined };
}

export async function deliverFiles(files: readonly { path: string; title?: string }[], ctx: DeliveryContext) {
  if (!files.length || files.length > 20) return failure('一次可交付 1–20 个文件。');
  const refs = new Map<string, ReturnType<typeof deliveryReference>>();
  const checks = [ctx.isCurrent];
  const versions: Array<() => Promise<boolean>> = [];
  for (const [index, file] of files.entries()) {
    if (!checks.every(check => check())) return failure('任务或权限已改变，请重试。');
    if (!file.path.trim() || blocked.test(file.path)) return failure('路径无效或涉及敏感文件。');
    try {
      const result = ctx.remoteHostId
        ? await checkRemoteFile(file.path, ctx, ctx.remoteHostId)
        : await checkLocalFile(file.path, ctx, checks);
      if (!result.ok) return result;
      const { target, size } = result;
      if (!Number.isSafeInteger(size) || size <= 0) return failure(`第 ${index + 1} 个文件为空或大小无效。`);
      if (files.length > 1 && result.stillCurrent) versions.push(result.stillCurrent);
      if (refs.has(target)) continue;
      const ref = deliveryReference(target, size, file.title);
      if (ctx.remoteHostId && ctx.sessionId) {
        ref.url += '&sessionId=' + encodeURIComponent(ctx.sessionId)
          + '&remoteHostId=' + encodeURIComponent(ctx.remoteHostId) + '&workdir=' + encodeURIComponent(ctx.workingDir);
      }
      refs.set(target, ref);
    } catch {
      return failure(`第 ${index + 1} 个文件无法读取，请检查路径与权限。`);
    }
  }
  if (!checks.every(check => check())) return failure('任务或权限已改变，请重试。');
  if (versions.length) {
    const valid = await Promise.all(versions.map(check => check().catch(() => false)));
    if (!checks.every(check => check())) return failure('任务或权限已改变，请重试。');
    const changed = valid.indexOf(false);
    if (changed !== -1) return failure(`第 ${changed + 1} 个文件已改变或无法读取，请核对后重试。`);
  }
  const result = { ok: true, xdt_delivered_files: [...refs.values()], message: '已在当前任务生成文件卡片。回复中简述内容即可。未确认下载、云同步或外部发送。' };
  return Buffer.byteLength(JSON.stringify(result)) <= 8192 ? result : failure('文件路径或标题过长，请缩短或分批交付。');
}
