/**
 * tool_result 落库正文上限(chat-data perf):全文不再无界写进 messages.content。
 *
 * 背景:7GB 级本地库里 tool_result 占了绝对大头(单条可达 MB 级、177 万行里
 * 4.5GB),而它既不进 FTS、不进嵌入、不做侧栏预览,device-link 同步到手机也早已
 * 截到 8KB(dispatch.ts REMOTE_TOOL_RESULT_CONTENT_LIMIT)。本地持久化对齐同一
 * 阈值:重开任务仍能看到开头 8K 字符;含卡片关联的结果保留关联及短预览的合法 JSON,
 * 避免截断破坏卡片配对。当前 turn 的完整内容继续走内存
 * resolvedContent,Agent 续跑走 SDK transcript,不依赖这张表。
 *
 * 媒体挂账契约:截断丢弃的尾部可能含首次出现的 cindy-media blob URL,调用方
 * 必须**先对原文扫 URL 挂账、再截断**(见 messagePersistBroadcaster 的
 * persistableToolResultContent),否则生成产物会被 recycler 判零引用回收。
 *
 * 纯函数:main 侧 broadcaster、Claude 导入准备层与 DB worker importer
 * (tx.ts / inline worker fallback)共用同一份,保证所有写入口一个口径。
 * 导入路径的媒体挂账在 main 侧对原文执行(worker 碰不到 cindy-media ledger)。
 */

import { extractToolResultDiagnostics, projectToolResultPresentation, type ToolResultDiagnostics } from '@cindy/maker-shared/tool-result-compaction';

export const TOOL_RESULT_PERSIST_CONTENT_LIMIT = 8 * 1024;

export const TOOL_RESULT_PERSIST_TRUNCATION_SUFFIX =
  '\n\n[tool result truncated: stored first 8KB]';

export function compactToolCardResult(text: string, limit: number, diagnostics?: ToolResultDiagnostics): string | null {
  return compactToolCardResultWithProjection(text, limit, diagnostics, projectToolResultPresentation);
}

/** Keep presentation references parseable; the full card lives in the card store.
 * Self-contained so the legacy inline DB worker can use the same implementation. */
export function compactToolCardResultWithProjection(
  text: string,
  limit: number,
  diagnostics: ToolResultDiagnostics | undefined,
  projectPresentation: typeof projectToolResultPresentation,
): string | null {
  if (!/xdt_(?:card_id|anchor_card_id|card_turn_end|image_url|video_url|audio_url|image_urls|video_urls|audio_urls|audio_tracks|media_produced|images_in_card|audio_in_card)|_xdt_(?:render_image|audio_tracks|model_files|actions)/.test(text)) {
    return null;
  }
  try {
    const payload = JSON.parse(text);
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
    const source = projectPresentation(payload);

    const encoder = new TextEncoder();
    const summary: Record<string, unknown> = {};
    let hasReference = false;
    const fits = (): boolean => encoder.encode(JSON.stringify(summary)).length <= limit;
    const add = (key: string, value: unknown): boolean => {
      if (value === undefined) return false;
      const serialized = JSON.stringify(value);
      if (!serialized || encoder.encode(serialized).length > 2048) return false;
      summary[key] = value;
      if (fits()) return true;
      delete summary[key];
      return false;
    };

    // Priority: card IDs & control booleans first (must survive even alongside diagnostics/media).
    for (const key of ['xdt_card_id', 'xdt_anchor_card_id']) {
      const value = source[key];
      if (typeof value === 'string' && value.length > 0 && value.length <= 128 && add(key, value)) {
        hasReference = true;
      }
    }
    for (const key of ['_xdt_render_image', 'xdt_images_in_card', 'xdt_audio_in_card', 'xdt_card_turn_end']) {
      if (typeof source[key] === 'boolean' && add(key, source[key])) {
        hasReference = true;
      }
    }
    for (const key of ['xdt_image_url', 'xdt_video_url', 'xdt_audio_url']) {
      const value = source[key];
      if (typeof value === 'string' && value.length > 0 && add(key, value)) {
        hasReference = true;
      }
    }

    if (typeof payload.ok === 'boolean') summary.ok = payload.ok;
    summary.truncated = true;
    if (diagnostics) summary.diagnostics = diagnostics;
    if (!fits()) {
      delete summary.diagnostics;
      if (!fits()) return null;
    }

    let remainingItems = 64;
    for (const key of [
      'xdt_image_urls', 'xdt_video_urls', 'xdt_audio_urls', 'xdt_audio_tracks',
      '_xdt_audio_tracks', 'xdt_media_produced', '_xdt_model_files',
    ]) {
      const value = source[key];
      if (!Array.isArray(value) || value.length === 0) continue;
      const kept: unknown[] = [];
      for (const entry of value.slice(0, 64)) {
        if (remainingItems === 0) break;
        const entryJson = JSON.stringify(entry);
        if (!entryJson || encoder.encode(entryJson).length > 2048) continue;
        kept.push(entry);
        summary[key] = kept;
        if (!fits()) {
          kept.pop();
          break;
        }
        remainingItems -= 1;
      }
      if (kept.length > 0) {
        summary[key] = kept;
        hasReference = true;
      } else {
        delete summary[key];
      }
    }

    const actions = source._xdt_actions as Record<string, unknown> | undefined;
    if (actions && typeof actions === 'object' && !Array.isArray(actions) &&
        typeof actions.provider === 'string' && typeof actions.jobId === 'string' &&
        Array.isArray(actions.buttons) && actions.buttons.length > 0 && add('_xdt_actions', actions)) {
      hasReference = true;
    }
    if (!hasReference) return null;

    summary.preview = '';
    const overhead = encoder.encode(JSON.stringify(summary)).length;
    if (overhead > limit) {
      delete summary.preview;
      return fits() ? JSON.stringify(summary) : null;
    }
    // Six bytes per code unit also covers JSON escaping and unpaired surrogates.
    let previewLen = Math.min(1024, Math.floor((limit - overhead) / 6));
    if (previewLen > 0) {
      const last = text.charCodeAt(previewLen - 1);
      if (last >= 0xd800 && last <= 0xdbff) previewLen -= 1;
    }
    summary.preview = text.slice(0, previewLen);
    return JSON.stringify(summary);
  } catch { return null; }
}

/**
 * 把 tool_result 正文截到落库上限,超限时带截断后缀。按字符数截(不是字节):
 * 上限的意义是"有界",不追求与 device-link 的字节口径逐字节一致。切点回退一位
 * 避免劈开 surrogate pair。幂等:已截断的文本长度必然 <= 上限,不会二次截断。
 */
// Inject the extractor so the inline worker can reuse this function without module imports.
export function createToolResultTextCap(extractDiagnostics: typeof extractToolResultDiagnostics) {
  return function capToolResultTextForPersist(
    text: string,
    limit = TOOL_RESULT_PERSIST_CONTENT_LIMIT,
  ): string {
    if (text.length <= limit) return text;
    const diagnostics = extractDiagnostics(text);
    const cardSummary = compactToolCardResult(text, limit, diagnostics);
    if (cardSummary !== null) return cardSummary;
    const diagnosticFooter = diagnostics ? `\n\n[tool result diagnostics: ${JSON.stringify(diagnostics)}]` : '';
    const suffix = (diagnosticFooter.length + TOOL_RESULT_PERSIST_TRUNCATION_SUFFIX.length <= limit
      ? diagnosticFooter : '') + TOOL_RESULT_PERSIST_TRUNCATION_SUFFIX;
    let cut = Math.max(0, limit - suffix.length);
    const lastKept = text.charCodeAt(cut - 1);
    if (cut > 0 && lastKept >= 0xd800 && lastKept <= 0xdbff) cut -= 1;
    return `${text.slice(0, cut)}${suffix}`;
  };
}

export const capToolResultTextForPersist = createToolResultTextCap(extractToolResultDiagnostics);

/** 导入行与 live 落库同一上限:只有字符串 tool_result 会被截;其它 role 原样返回。 */
export function capImportedToolResultContent(role: string, content: unknown): unknown {
  if (role !== 'tool_result' || typeof content !== 'string') return content;
  return capToolResultTextForPersist(content);
}
