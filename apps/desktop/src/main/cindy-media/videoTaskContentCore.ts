import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { MediaDownloadError, TRANSFER_BUDGET_MS, type downloadMediaResultWith } from './mediaDownloadCore.js';
import { readGatewayVideoBilling, type GatewayVideoBillingProjection } from '../usage/gatewayVideoSettlementHeader.js';
import { isMediaUrlWithinBase, type ProviderVideoConnection } from './providerMediaRuntime.js';

const DISK_RESERVE_BYTES = 256n * 1024n * 1024n;

async function availableDownloadBytes(directory: string): Promise<bigint> {
  try {
    const space = await fs.statfs(directory, { bigint: true });
    return space.bavail * space.bsize - DISK_RESERVE_BYTES;
  } catch {
    throw new MediaDownloadError('MEDIA_DOWNLOAD_UNAVAILABLE', '无法确认视频临时文件的可用磁盘空间，生成结果已保留');
  }
}

function taskContentPath(taskId: string, template = '/videos/{taskId}/content'): string {
  if (!taskId || taskId.length > 256 || taskId === '.' || taskId === '..') throw new MediaDownloadError('MEDIA_RESULT_INVALID', '视频任务 ID 无效');
  if (!template.startsWith('/') || template.startsWith('//') || template.includes('\\') || !template.includes('{taskId}')) {
    throw new MediaDownloadError('MEDIA_RESULT_INVALID', '视频任务内容路径无效');
  }
  return template.replaceAll('{taskId}', encodeURIComponent(taskId));
}

export function videoTaskContentUrl(taskId: string, baseUrl: string, contentPath?: string): string {
  const url = `${baseUrl.replace(/\/+$/, '')}${taskContentPath(taskId, contentPath)}`;
  if (!isMediaUrlWithinBase(url, baseUrl)) throw new MediaDownloadError('MEDIA_RESULT_INVALID', '视频任务内容路径越出当前连接范围');
  return url;
}

export function isVideoTaskContentRef(raw: string, taskId: string, baseUrl: string, contentPath?: string): boolean {
  if (!taskId || taskId.length > 256 || taskId === '.' || taskId === '..') return false;
  const relative = taskContentPath(taskId, contentPath);
  const base = baseUrl.replace(/\/+$/, '');
  return raw === relative || raw === relative.slice(1) ||
    raw === `${new URL(base).pathname}${relative}` || raw === `${base}${relative}`;
}

export type VideoTaskContentFetch = (url: string, init: RequestInit) => Promise<Response>;

export async function fetchVideoTaskContentWith(
  outboundFetch: VideoTaskContentFetch,
  connection: ProviderVideoConnection,
  taskId: string,
  signal?: AbortSignal,
  contentPath?: string,
  gateway?: {
    observeBilling(projection: GatewayVideoBillingProjection): Promise<void>;
    downloadRedirect?(url: string): ReturnType<typeof downloadMediaResultWith>;
  },
): Promise<{ filePath: string; headerMime: string | null; dispose(): Promise<void> }> {
  const url = videoTaskContentUrl(taskId, connection.baseUrl, contentPath);
  const started = Date.now();
  for (let attempt = 0; attempt < 3; attempt += 1) {
    connection.assertCurrent();
    signal?.throwIfAborted();
    const remaining = 120_000 - (Date.now() - started);
    if (remaining <= 0) break;
    const controller = new AbortController();
    let timeout = setTimeout(() => controller.abort(), remaining);
    timeout.unref?.();
    let idle: ReturnType<typeof setTimeout> | undefined;
    const resetIdle = () => { clearTimeout(idle); idle = setTimeout(() => controller.abort(), 30_000); idle.unref?.(); };
    let response: Response | undefined;
    let tempDir: string | undefined;
    let success = false;
    resetIdle();
    try {
      response = await outboundFetch(url, {
        method: 'GET', headers: { ...connection.headers, Accept: 'video/*' }, redirect: 'manual',
        signal: signal ? AbortSignal.any([controller.signal, signal]) : controller.signal,
      });
      connection.assertCurrent();
      if (gateway) await gateway.observeBilling(readGatewayVideoBilling(response));
      if (gateway?.downloadRedirect && [301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get('location');
        if (!location || !URL.canParse(location, url)) {
          throw new MediaDownloadError('MEDIA_RESULT_INVALID', '视频内容接口没有返回有效的跳转地址');
        }
        const redirect = new URL(location, url);
        await response.body?.cancel().catch(() => undefined);
        response = undefined;
        return gateway.downloadRedirect(redirect.href);
      }
      if (gateway && response.status === 403) {
        throw new MediaDownloadError('MEDIA_DOWNLOAD_URL_EXPIRED', '原视频任务的内容地址已失效，生成结果已保留');
      }
      if (response.status >= 300 && response.status < 400) throw new MediaDownloadError('MEDIA_DOWNLOAD_UNAVAILABLE', '原视频任务的内容接口发生重定向，已停止读取');
      if (!response.ok) throw new MediaDownloadError(response.status >= 500 || [408, 425, 429].includes(response.status) ? 'MEDIA_DOWNLOAD_FAILED' : 'MEDIA_DOWNLOAD_UNAVAILABLE', `原视频任务的内容接口返回 HTTP ${response.status}，生成结果已保留`);
      if (!response.body) throw new MediaDownloadError('MEDIA_RESULT_INVALID', '视频内容为空');
      clearTimeout(timeout);
      timeout = setTimeout(() => controller.abort(), TRANSFER_BUDGET_MS - (Date.now() - started));
      timeout.unref?.();
      tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-media-video-task-'));
      const maxBytes = (await availableDownloadBytes(tempDir)) / 2n;
      let writtenBytes = 0n;
      const filePath = path.join(tempDir, 'result');
      const file = await fs.open(filePath, 'wx', 0o600);
      const reader = response.body.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          connection.assertCurrent();
          signal?.throwIfAborted();
          resetIdle();
          const chunkBytes = BigInt(value.byteLength);
          const nextBytes = writtenBytes + chunkBytes;
          if (nextBytes > maxBytes || nextBytes + chunkBytes > await availableDownloadBytes(tempDir)) {
            throw new MediaDownloadError('MEDIA_DOWNLOAD_UNAVAILABLE', '视频下载所需空间超过可用磁盘预算，生成结果已保留；请清理空间后读取原任务，不要重新生成');
          }
          await file.writeFile(value);
          writtenBytes = nextBytes;
        }
      } finally { await reader.cancel().catch(() => undefined); reader.releaseLock(); await file.close(); }
      connection.assertCurrent();
      signal?.throwIfAborted();
      const completedDir = tempDir;
      success = true;
      return {
        filePath,
        headerMime: response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() ?? null,
        dispose: () => fs.rm(completedDir, { recursive: true, force: true }).catch(() => undefined),
      };
    } catch (error) {
      connection.assertCurrent();
      signal?.throwIfAborted();
      if (error instanceof MediaDownloadError && error.code !== 'MEDIA_DOWNLOAD_FAILED') throw error;
      if (attempt >= 2) throw new MediaDownloadError('MEDIA_DOWNLOAD_FAILED', '原视频任务的内容读取失败，生成结果已保留；不要重新生成');
    } finally {
      clearTimeout(timeout); clearTimeout(idle);
      await response?.body?.cancel().catch(() => undefined);
      if (tempDir && !success) await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
  throw new MediaDownloadError('MEDIA_DOWNLOAD_FAILED', '原视频任务的内容读取超时，生成结果已保留');
}

type VideoTaskContentArgs = Parameters<typeof fetchVideoTaskContentWith> extends [VideoTaskContentFetch, ...infer Rest] ? Rest : never;

export function createVideoTaskContent(outboundFetch: VideoTaskContentFetch) {
  return {
    videoTaskContentUrl,
    isVideoTaskContentRef,
    fetchVideoTaskContent: (...args: VideoTaskContentArgs) => fetchVideoTaskContentWith(outboundFetch, ...args),
  };
}
