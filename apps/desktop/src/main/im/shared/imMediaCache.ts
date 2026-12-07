import type { IMHost } from '@cindy/im';
import { integrationCacheKey, type createIntegrationCache } from '../../cindy-media/integrationCacheCore.js';
import { createLogger } from '../../logger.js';
import { verifiedInboundMediaMime } from './inboundMediaVerify.js';

type Cache = ReturnType<typeof createIntegrationCache>;
type IMHostMediaCache = NonNullable<IMHost['media']>;

export function createImMediaCache(ports: {
  put: Cache['integrationCachePut'];
  get: Cache['integrationCacheGet'];
  pin(hash: string): Promise<void>;
  resolveImage(url: string): string;
  fetchPublicImage?: IMHostMediaCache['fetchRemoteImage'];
}): IMHostMediaCache {
  const log = createLogger('im:media-cache');
  return {
    cacheImage: async ({ integration, token, buffer, mimeType, staging }) => {
      const hit = await ports.put({
        cacheKey: integrationCacheKey(integration, token),
        integration,
        buffer,
        mimeType: verifiedInboundMediaMime(buffer, mimeType, 'image'),
        // 常规入站图直接按用户附件保存；需要跨账户竞态保护的 transport 可先
        // 以可回收 staging 写入，确认归属后由消息落库的 pinBlob 提升为用户附件。
        isCache: staging === true,
      });
      return {
        absPath: hit.absPath,
        url: hit.url,
        mimeType: hit.mimeType,
        ...(staging ? { discard: hit.rollbackRef } : {}),
      };
    },
    cacheMedia: async ({ integration, token, buffer, mimeType }) => {
      const hit = await ports.put({
        cacheKey: integrationCacheKey(integration, token),
        integration,
        buffer,
        mimeType: verifiedInboundMediaMime(buffer, mimeType, 'av'),
        // IM 入站媒体最终属于用户附件；在消息落库挂 session owner 前先按
        // 可回收暂存处理，失效账户只回滚本次新增的 cache ref。
        isCache: true,
      });
      return {
        absPath: hit.absPath,
        url: hit.url,
        mimeType: hit.mimeType,
        discard: hit.rollbackRef,
      };
    },
    getCachedImage: async (integration, token, options) => {
      const hit = await ports.get(integrationCacheKey(integration, token));
      if (!hit) return null;
      // Cache lookup can outlive logout/account replacement. Re-check the
      // transport-owned boundary immediately before pinning so stale media is
      // not promoted without a message/session owner.
      if (options?.shouldReuse?.() === false) return null;
      // 背景附件复用保留 isCache 状态，由缓存回收管理生命周期。
      // 普通入站命中不走 cacheImage,但 IM 复用的可能是 MCP 侧 isCache=true 的缓存
      // blob(feishu 两边有意共用 `feishu:<token>` 命名空间)——IM 语义是用户
      // 附件,同 cacheImage 口径降级为非 cache(review P1);降级失败只警告,
      // 不阻断附件复用(消息落库挂账钩子的 pinBlob 是第二道自愈)。
      try {
        if (!options?.staging) await ports.pin(hit.hash);
      } catch (err) {
        log.warn('im getCachedImage: pinBlob failed', {
          integration,
          hash: hit.hash,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return { absPath: hit.absPath, url: hit.url, mimeType: hit.mimeType };
    },
    resolveMediaUrl: (url) => {
      try {
        return url.startsWith('cindy-media://') || url.startsWith('xdt-image://')
          ? ports.resolveImage(url)
          : null;
      } catch {
        return null;
      }
    },
    fetchRemoteImage: ports.fetchPublicImage,
  };
}
