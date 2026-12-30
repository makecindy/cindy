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

const allowed = (value: string) => !blocked.test(value) && isPathAllowedAgainst(value, getSensitiveMediaBlocklist());
const expired = () => failure('任务或权限已改变，请重试。');

export function deliveryReference(target: string, size: number, title?: string) {
  return { url: toolFileUrl(target), size, ...(title?.trim() ? { title: title.trim() } : {}) };
}

async function checkLocalFile(input: string, ctx: DeliveryContext, checks: Array<() => boolean>) {
  const candidate = path.resolve(ctx.workingDir, input);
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

async function diagnoseBatch(
  files: readonly { path: string }[],
  start: number,
  ctx: DeliveryContext,
  isCurrent: () => boolean,
  fallback: ReturnType<typeof failure>,
) {
  if (ctx.remoteHostId || start + 1 === files.length) return fallback;
  const root = path.resolve(ctx.workingDir);
  if (!files.every(({ path: name }) => name && name.trim() === name && name !== '.' && name !== '..'
    && !/[\\/:]/.test(name) && allowed(path.join(root, name)))) return fallback;

  const missing: number[] = [];
  const empty: number[] = [];
  try {
    if (!isCurrent()) return expired();
    if (!await authorizedSessionPathStillBound(root, root)) return fallback;
    const before = await fs.lstat(root, { bigint: true });
    if (!before.isDirectory()) return fallback;
    for (let i = start; i < files.length; i++) {
      if (!isCurrent()) return expired();
      const target = path.join(root, files[i]!.path);
      const stat = await fs.lstat(target, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      if (!stat) missing.push(i + 1);
      else if (!stat.isFile() || stat.nlink !== 1n) return fallback;
      else if (stat.size === 0n) empty.push(i + 1);
      else if (i === start) return fallback;
    }
    if (missing.length + empty.length < 2) return fallback;
    const after = await fs.lstat(root, { bigint: true });
    if (before.dev !== after.dev || before.ino !== after.ino || before.ctimeNs !== after.ctimeNs
      || !await authorizedSessionPathStillBound(root, root)) return fallback;
  } catch {
    return fallback;
  }
  if (!isCurrent()) return expired();
  const absent = missing.length ? `第 ${missing.join('、')} 个文件未找到。` : '';
  const zero = empty.length ? `第 ${empty.join('、')} 个文件为空。` : '';
  return failure(`本批未交付。${absent}${zero}请核对后整批重试。`);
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
  const isCurrent = () => checks.every(check => check());
  const versions: Array<() => Promise<boolean>> = [];
  for (const [index, file] of files.entries()) {
    if (!isCurrent()) return expired();
    if (!file.path.trim() || blocked.test(file.path)) return failure('路径无效或涉及敏感文件。');
    try {
      const result = ctx.remoteHostId
        ? await checkRemoteFile(file.path, ctx, ctx.remoteHostId)
        : await checkLocalFile(file.path, ctx, checks);
      if (!result.ok) return result;
      const { target, size } = result;
      if (!Number.isSafeInteger(size) || size <= 0) {
        const invalid = failure(`第 ${index + 1} 个文件为空或大小无效。`);
        return size === 0 ? diagnoseBatch(files, index, ctx, isCurrent, invalid) : invalid;
      }
      if (files.length > 1 && result.stillCurrent) versions.push(result.stillCurrent);
      if (refs.has(target)) continue;
      const ref = deliveryReference(target, size, file.title);
      if (ctx.remoteHostId && ctx.sessionId) {
        ref.url += '&sessionId=' + encodeURIComponent(ctx.sessionId)
          + '&remoteHostId=' + encodeURIComponent(ctx.remoteHostId) + '&workdir=' + encodeURIComponent(ctx.workingDir);
      }
      refs.set(target, ref);
    } catch (error) {
      const unreadable = failure(`第 ${index + 1} 个文件无法读取，请检查路径与权限。`);
      return (error as NodeJS.ErrnoException)?.code === 'ENOENT'
        ? diagnoseBatch(files, index, ctx, isCurrent, unreadable) : unreadable;
    }
  }
  if (!isCurrent()) return expired();
  if (versions.length) {
    const valid = await Promise.all(versions.map(check => check().catch(() => false)));
    if (!isCurrent()) return expired();
    const changed = valid.indexOf(false);
    if (changed !== -1) return failure(`第 ${changed + 1} 个文件已改变或无法读取，请核对后重试。`);
  }
  const result = { ok: true, xdt_delivered_files: [...refs.values()], message: '已在当前任务生成文件卡片。回复中简述内容即可。未确认下载、云同步或外部发送。' };
  return Buffer.byteLength(JSON.stringify(result)) <= 8192 ? result : failure('文件路径或标题过长，请缩短或分批交付。');
}
