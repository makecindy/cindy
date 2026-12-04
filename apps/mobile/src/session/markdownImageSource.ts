import { classifyChatPathLinkTarget, resolveChatAbsPath, toWorkdirRel } from './chatPathCandidate';

// 安全图片协议:http(s) + xdt-image/xdt-file(MCP Jira/Confluence 等合同会在 Markdown 里内嵌
// ![](xdt-image://...);xdt 系经 remote-media resolver 取图,非直连预览)+ cindy-media
// (媒体总仓迁移后生成图的新地址形态,同走 resolver)。⚠️ 不含桌面端的
// cindy-remote-media://:它不在手机 resolver 门(isPayloadDesktopLocalMediaUrl)内,点开必失败,
// 收进来只会产出死图(review 实捉),留作字面文本更诚实。
export const SAFE_IMAGE_SRC_RE = /^(?:https?|xdt-image|xdt-file|cindy-media):\/\//i;

// 图片 URL 是否可直连预览(WebView/RN Image 直接加载):http(s) 可以;xdt 系 scheme 需要经
// device-link resolver 换成可下载地址,渲染层按占位 chip 展示、点开后由查看器完成解析。
export function isMobileMarkdownImageDirectUrl(url: string): boolean {
  return /^https?:\/\//i.test(url);
}

// 协议归一为小写(RFC 3986 scheme 大小写不敏感):下游 bridge 校验、图集匹配、
// 共享的 previewable 判断(isPayloadDirectPreviewableUrl 大小写敏感 startsWith)都按小写协议工作。
export function normalizeImageUrlScheme(url: string): string {
  return url.replace(/^(https?|xdt-image|xdt-file|cindy-media):\/\//i, (matched) => matched.toLowerCase());
}

/**
 * Markdown 图片地址 → 手机可消费地址。本地相对路径必须在消费点结合被控端
 * workdir 解析,再复用既有 xdt-file/media:fetch 链路;不让手机尝试读取 file://。
 * 原始路径只在这里解包一次,避免空格、%20 与字面百分号被二次编码。cacheKey
 * 用消息身份区分同一路径的后续引用,让手机端按 URL 缓存的 resolver 不复用旧图。
 * SSH 会话额外携带 sessionId + remoteHostId + workdir；被控端必须按 sessionId
 * 反查可信 SSH 上下文后再走 file-service，绝不能只信 Markdown URL 里的路径边界。
 */
export function mobileMarkdownImageUrlForWorkdir(
  url: string,
  workdir?: string,
  cacheKey?: string,
  remoteHostId?: string,
  sessionId?: string,
): string | null {
  if (SAFE_IMAGE_SRC_RE.test(url)) {
    const normalized = normalizeImageUrlScheme(url);
    if (!normalized.startsWith('xdt-file://')) return normalized;
    try {
      const parsed = new URL(normalized);
      if (!parsed.searchParams.get('path')) return null;
      // 旧 cache key 同样来自 Markdown，不得影响当前消息的资源身份；统一在上下文后重建。
      parsed.searchParams.delete('v');
      if (remoteHostId) {
        if (!workdir || !sessionId) return null;
        // 必须覆盖而非 append：Markdown 来源不可信，旧参数不得选择其它 SSH 会话/host/workdir。
        parsed.searchParams.delete('sessionId');
        parsed.searchParams.delete('remoteHostId');
        parsed.searchParams.delete('workdir');
        parsed.searchParams.set('sessionId', sessionId);
        parsed.searchParams.set('remoteHostId', remoteHostId);
        parsed.searchParams.set('workdir', workdir);
      } else {
        // 本地会话同样不能信任 Markdown 自带的 SSH context，否则会把本机取件导向任意 SSH host。
        parsed.searchParams.delete('sessionId');
        parsed.searchParams.delete('remoteHostId');
        parsed.searchParams.delete('workdir');
      }
      if (cacheKey) parsed.searchParams.set('v', cacheKey);
      return parsed.toString();
    } catch {
      return null;
    }
  }
  if (!workdir || !classifyChatPathLinkTarget(url)) return null;
  const absPath = resolveChatAbsPath(url, workdir);
  const base = `xdt-file://open?path=${encodeURIComponent(absPath)}`;
  if (remoteHostId && !sessionId) return null;
  const sshContext = remoteHostId && sessionId
    ? `&sessionId=${encodeURIComponent(sessionId)}&remoteHostId=${encodeURIComponent(remoteHostId)}&workdir=${encodeURIComponent(workdir)}`
    : '';
  const version = cacheKey ? `&v=${encodeURIComponent(cacheKey)}` : '';
  return `${base}${sshContext}${version}`;
}

/** Automatic previews must not upload arbitrary model-named files. Explicit
 * clicks keep the existing viewer path; the Host enforces baseDir after realpath. */
export function mobileMarkdownManagedImagePreviewUrl(
  url: string, workdir?: string, cacheKey?: string, remoteHostId?: string, sessionId?: string,
): string | null {
  const resolved = mobileMarkdownImageUrlForWorkdir(url, workdir, cacheKey, remoteHostId, sessionId);
  if (!resolved || isMobileMarkdownImageDirectUrl(resolved)) return null;
  if (!resolved.startsWith('xdt-file://')) return resolved;
  if (!workdir) return null;
  const parsed = new URL(resolved);
  const file = parsed.searchParams.get('path');
  if (!file || toWorkdirRel(workdir, file) === null) return null;
  // Do not trust baseDir supplied in Markdown (including duplicate parameters).
  parsed.searchParams.delete('baseDir');
  parsed.searchParams.set('baseDir', workdir);
  return parsed.toString();
}
