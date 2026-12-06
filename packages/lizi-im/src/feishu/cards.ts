/**
 * feishu/cards.ts
 * ---------------------------------------------------------------------------
 * Feishu interactive-card JSON shape templates.
 *
 * 飞书有两套 schema：
 *   - v1: {config, header, elements:[{tag:'div'|'action', ...}]} — supports
 *     button actions (interactive). 我们用这个。
 *   - v2: {schema:'2.0', body:{elements:[...]}} — 弃用了 action tag (实测
 *     2026-04 长连接模式下 v2+action 会报 230099/200861 "no longer support
 *     this capability"). 不用。
 *
 * 流式纯文本卡片（无按钮）走 v2 markdown 元素效率更高 (纯渲染) — 见
 * `streamingText.ts` 里的 `buildStreamingTextCard`.
 */

import type { InteractiveCardSpec, StreamingProcessRecord } from '../types.js';
import { collectXdtImageRefs } from '../xdtRefs.js';
import { messages as transportMessages } from './messages.js';
import { spaceReplyEmphasis } from './replyEmphasis.js';

/** Feishu caps serialized card request bodies at 30 KB. */
export const FEISHU_CARD_REQUEST_MAX_BYTES = 30 * 1024;

const FEISHU_TEXT_REQUEST_MAX_BYTES = 150 * 1024;

export function cardPayloadBytes(payload: { content: string }): number {
  return Buffer.byteLength(JSON.stringify(payload), 'utf8');
}

/** Keep a previously deliverable one-off send intact if expanding names would exceed the limit. */
export function fitMentionPayload<T extends { content: string; msg_type: string }>(data: T, originalBody?: () => unknown): T {
  const limit = data.msg_type === 'text' ? FEISHU_TEXT_REQUEST_MAX_BYTES : FEISHU_CARD_REQUEST_MAX_BYTES;
  if (originalBody && cardPayloadBytes(data) > limit) {
    return { ...data, content: JSON.stringify(originalBody()) };
  }
  return data;
}

/**
 * 去掉 markdown inline code 的反引号，保留 fenced code block（```）不动。
 * 飞书深色主题下 inline code 渲染为高对比黑底色块，大量使用时视觉噪音很重。
 */
function stripInlineCode(text: string): string {
  const parts: string[] = [];
  // 按 fenced code block 切分，奇数段是代码块内容（保持原样）
  const segments = text.split(/(```[\s\S]*?```)/g);
  for (let i = 0; i < segments.length; i++) {
    if (i % 2 === 1) {
      parts.push(segments[i]);
    } else {
      // 非代码块区域：去掉 inline code 反引号（支持 `` `code` `` 和 ``` ``code`` ```）
      parts.push(stripSegmentInlineCode(segments[i]));
    }
  }
  return parts.join('');
}

/**
 * `seg.replace(/`+([^`]+)`+/g, '$1')` 的线性扫描等价实现：
 * 「反引号串 + 非反引号内容 + 反引号串」只留内容。原正则在长反引号串上
 * 会 O(n²) 回溯（CodeQL js/polynomial-redos）。
 */
function stripSegmentInlineCode(seg: string): string {
  let out = '';
  let i = 0;
  while (i < seg.length) {
    const open = seg.indexOf('`', i);
    if (open === -1) {
      out += seg.slice(i);
      break;
    }
    out += seg.slice(i, open);
    let openEnd = open + 1;
    while (openEnd < seg.length && seg.charCodeAt(openEnd) === 0x60) openEnd += 1;
    const close = seg.indexOf('`', openEnd);
    if (close === -1) {
      // 后面再无反引号，闭合不了，剩余部分原样保留
      out += seg.slice(open);
      break;
    }
    out += seg.slice(openEnd, close);
    let closeEnd = close + 1;
    while (closeEnd < seg.length && seg.charCodeAt(closeEnd) === 0x60) closeEnd += 1;
    i = closeEnd;
  }
  return out;
}

// ── interactive (with buttons) — schema v1 ─────────────────────────────────────

interface ButtonValueWrapper {
  /** Business-defined button id, mapped from InteractiveCardButton.id. */
  id: string;
  /** Remaining payload, mapped from InteractiveCardButton.payload. */
  [key: string]: unknown;
}

function buttonElement(
  text: string,
  type: 'primary' | 'default' | 'danger',
  value: ButtonValueWrapper,
  fill: boolean,
): unknown {
  return {
    tag: 'button',
    text: { tag: 'plain_text', content: text },
    type,
    // fill: 按钮按卡片最大宽度展开(JSON 1.0 按钮的 width 属性), 选项列表
    // 一行一个, 文字不再因同行挤多个按钮而被压缩省略。
    ...(fill ? { width: 'fill' } : {}),
    value,
  };
}

/**
 * 飞书 v1 单个 action 模块最多 5 个交互组件。超出时拆成多个 action 模块,
 * 否则 sendInteractiveCard 会被拒绝, 调用方按空 answers 继续。
 */
export const FEISHU_V1_ACTION_MAX_COMPONENTS = 5;

function chunkButtons<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size) as T[]);
  return out;
}

/**
 * Build a feishu v1 interactive card JSON from an InteractiveCardSpec.
 * Buttons are split across action modules of FEISHU_V1_ACTION_MAX_COMPONENTS
 * (单模块不能超过 5 个).
 *
 * 默认横排: 同一模块内的按钮按窄屏自适应布局挤在一行, 按钮多、文案长时
 * 飞书会压缩文字。`buttonLayout: 'list'` 的选项卡改为 flow 布局 + 满宽按钮,
 * 每个选项独占一行、完整显示文案; 按钮 value 与回调路径不变。
 */
export function buildInteractiveCardV1(spec: InteractiveCardSpec): unknown {
  const elements: unknown[] = [];
  const list = spec.buttonLayout === 'list';

  if (spec.title) {
    elements.push({
      tag: 'div',
      text: { tag: 'lark_md', content: `**${spec.title}**` },
    });
  }
  if (spec.body) {
    elements.push({
      tag: 'div',
      text: { tag: 'lark_md', content: stripInlineCode(spec.body) },
    });
  }
  if (spec.buttons.length > 0) {
    for (const group of chunkButtons(spec.buttons, FEISHU_V1_ACTION_MAX_COMPONENTS)) {
      elements.push({
        tag: 'action',
        ...(list ? { layout: 'flow' } : {}),
        actions: group.map((b) =>
          buttonElement(
            b.label,
            b.type ?? 'default',
            {
              id: b.id,
              ...(b.payload ?? {}),
            },
            list,
          ),
        ),
      });
    }
  }

  return {
    // update_multi: true 把卡片标记为"共享卡片", 让 im.v1.message.patch 的更新
    // 持久化到消息历史 — 否则飞书按"独立卡片"处理, patch 只对当下操作的人临时
    // 生效, 历史里 content 还是原卡, 换设备/重新拉取会 revert 回最初样子。
    config: { wide_screen_mode: true, update_multi: true },
    elements,
  };
}

// ── plain markdown (no buttons) — schema v2 ───────────────────────────────────

/**
 * Build a feishu v2 markdown-only card. Used by streamingText for high-frequency
 * patches (v2 is more efficient for pure-text rendering).
 */
export function buildMarkdownCardV2(text: string, footerNote?: string): unknown {
  const elements: unknown[] = [
    {
      tag: 'markdown',
      content: stripInlineCode(spaceReplyEmphasis(text)),
    },
  ];
  if (footerNote) {
    elements.push({
      tag: 'markdown',
      content: `<font color='grey'>${footerNote.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</font>`,
      text_size: 'notation',
    });
  }
  return {
    schema: '2.0',
    config: { update_multi: true },
    body: {
      elements,
    },
  };
}

/**
 * Body elements of a feishu v2 card with mixed markdown text and inline `img`
 * elements for managed-image references resolved to feishu image_keys. Falls
 * back to italicised "_[图片加载失败:alt]_" placeholder text when imageMap is
 * missing the URL (upload failed).
 *
 * 图片引用识别用 xdtRefs 的共享双协议正则(老 xdt-image + 媒体总仓
 * cindy-media)——此前这里是只认 xdt-image 的本地副本,cindy-media 引用
 * 匹配不上:上传拿到了 image_key 却拼不进卡片,正文残留字面量 markdown。
 *
 * Used by buildReplyCardV2 (streamingText finalize) after all managed image
 * URLs have been uploaded in parallel.
 */
function mixedBodyElements(
  text: string,
  imageMap: Map<string, string>,
  appendImageKeys?: ReadonlyArray<string>,
): unknown[] {
  const elements: unknown[] = [];
  let lastIdx = 0;
  for (const ref of collectXdtImageRefs(text)) {
    const before = text.slice(lastIdx, ref.start);
    if (before) elements.push({ tag: 'markdown', content: stripInlineCode(before) });
    const { alt, url } = ref;
    const key = imageMap.get(url);
    if (key) {
      elements.push({
        tag: 'img',
        img_key: key,
        alt: { tag: 'plain_text', content: alt },
      });
    } else {
      elements.push({
        tag: 'markdown',
        content: transportMessages.card.imageLoadFailed(alt || url),
      });
    }
    lastIdx = ref.end;
  }
  const tail = text.slice(lastIdx);
  if (tail) elements.push({ tag: 'markdown', content: stripInlineCode(tail) });
  // 追加来自 tool_result 的图片 (没有对应 markdown 链接, 直接挂在末尾):
  // 调用方已经把它们 upload 拿到 image_key, 这里只负责拼 element。
  if (appendImageKeys && appendImageKeys.length > 0) {
    for (const key of appendImageKeys) {
      elements.push({
        tag: 'img',
        img_key: key,
        alt: { tag: 'plain_text', content: '' },
      });
    }
  }
  return elements;
}

// ── final reply card: process record + body + part note — schema v2 ───────────

/**
 * 过程记录的折叠面板: 默认收起成一行标题, 点开是本轮的逐项工作记录。
 * 收起时不占正文的阅读空间, 想核对「它到底做了什么」时不用回桌面端。
 */
function processPanelElement(process: StreamingProcessRecord): unknown {
  return {
    tag: 'collapsible_panel',
    expanded: false,
    header: {
      title: { tag: 'plain_text', content: process.title },
      vertical_align: 'center',
      icon: { tag: 'standard_icon', token: 'down-small-ccm_outlined', size: '16px 16px' },
      icon_position: 'right',
      icon_expanded_angle: -180,
    },
    border: { color: 'grey', corner_radius: '5px' },
    vertical_spacing: '8px',
    padding: '8px 8px 8px 8px',
    elements: [
      {
        tag: 'markdown',
        content: stripInlineCode(process.lines.join('\n')),
        text_size: 'notation',
      },
    ],
  };
}

export interface ReplyCardSpec {
  /** 正文 markdown(这一张卡片承载的那一段)。 */
  text: string;
  /** 正文里托管图片 → image_key; 传 null 表示本条回复没有图片, 正文按纯文本卡处理。 */
  imageMap: Map<string, string> | null;
  /** 挂在正文之后的图片(tool_result 带来的, 没有对应 markdown 链接)。 */
  appendImageKeys?: ReadonlyArray<string>;
  /** 过程记录(只放在第一张卡片上)。 */
  process?: StreamingProcessRecord;
  /** 分条送达时每张卡片底部的页码附注。 */
  partNote?: string;
  /** 共享官方 Bot 群聊卡片底部的归属署名附注（私聊与个人 Bot 省略）。 */
  footerNote?: string;
}

/**
 * 终稿卡片: [过程记录(折叠)] + 正文 + [页码附注] + [共享 Bot 归属署名]。
 * 没有过程记录、图片、署名也不分条时, 结果与 buildMarkdownCardV2 完全一致。
 */
export function buildReplyCardV2(spec: ReplyCardSpec): unknown {
  const text = spaceReplyEmphasis(spec.text);
  const body =
    spec.imageMap === null && !spec.appendImageKeys?.length
      ? [{ tag: 'markdown', content: stripInlineCode(text) }]
      : mixedBodyElements(text, spec.imageMap ?? new Map(), spec.appendImageKeys);
  if (body.length === 0) body.push({ tag: 'markdown', content: transportMessages.streaming.emptyReply });
  const elements: unknown[] = [];
  if (spec.process) elements.push(processPanelElement(spec.process));
  elements.push(...body);
  if (spec.partNote) {
    elements.push({
      tag: 'markdown',
      content: `<font color='grey'>${spec.partNote}</font>`,
      text_size: 'notation',
    });
  }
  if (spec.footerNote) {
    elements.push({
      tag: 'markdown',
      content: `<font color='grey'>${spec.footerNote.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</font>`,
      text_size: 'notation',
    });
  }
  return { schema: '2.0', config: { update_multi: true }, body: { elements } };
}
