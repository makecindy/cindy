import { conversationShareRows } from "./conversationShareSequence";
import {
  splitRichAnswer,
  type RichValues,
} from "@cindy/maker-shared/rich-answer";
import {
  conversationShareReadableBody,
  conversationShareRichHtml,
} from "./conversationShareRichAnswer";
import { layoutConversationShareRichBody } from "./conversationShareRichSvg";
import { redactSensitiveText } from "@cindy/maker-shared/error-redaction";
import { summarizeMessageBubblePresentation } from "@cindy/maker-shared/message-presentation";
import { buildKatexLoaderJs } from "@/session/mathWebViewHtml";
import { buildMermaidLoaderJs } from "@/session/mermaidWebViewHtml";
import {
  buildSelectableMarkdownCss,
  buildSelectableMarkdownFragmentHtml,
  type SelectableMarkdownHtmlOptions,
} from "@/session/selectableMarkdownHtml";
import { buildMessageContentLayout } from "@/session/messageContentLayout";
import { buildMobileReadableViewportLayout } from "@/session/responsiveViewportLayout";
import { collectMobileMarkdownImages } from "@/session/messageMarkdown";
import { lineHeight, radius, spacing, typeScale } from "@/theme/tokens";

export type ConversationShareAvatarPreset = "cindy" | "dash" | "lizi";

/** Optional group-chat speaker identity rendered beside messages in group share images. */
export interface ConversationShareAuthor {
  /** Stable speaker key for grouping adjacent messages from the same author without a gap. */
  key: string;
  /** Speaker display name shown above the message. */
  name: string;
  isBuddy?: boolean;
  /** Optional avatar image URI prepared into `message.images`. */
  avatarUri?: string;
  /** Bundled preset avatar (`cindy://avatar/preset/*`). */
  avatarPreset?: ConversationShareAvatarPreset;
  /** Single emoji or initial grapheme used when no image is available or decoding fails. */
  avatarText: string;
  /** Optional circular tint background color for text/emoji fallback. */
  avatarBackground?: string;
}

/** 分享图只含消息内容：1:1 会话不带消息来源；群聊可携带发言人头像与名字以区分角色。 */
export interface ConversationShareMessage {
  attachments?: readonly ConversationShareAttachment[];
  author?: ConversationShareAuthor;
  clientId: string;
  kind: "user" | "assistant";
  body: string;
  bodyParts?: readonly ConversationShareBodyPart[];
  secondaryBody?: string;
  /** 自己发的消息:聊天里按「我的消息气泡颜色」着色,分享图同样着色。 */
  ownUserBubble?: boolean;
  /** Export-only decoded images, keyed by attachment/Markdown/avatar source. */
  images?: ReadonlyMap<string, ConversationShareImage>;
  richStateKey?: string;
  richValues?: Readonly<Record<number, RichValues>>;
}

/** In a group, only the viewer's messages use the right-hand bubble. */
export function conversationShareBubbleKind(message: ConversationShareMessage): ConversationShareMessage["kind"] {
  if (message.author) return message.ownUserBubble ? "user" : "assistant";
  return message.kind;
}

export interface ConversationShareImage {
  uri: string;
  width: number;
  height: number;
}

export interface ConversationShareAttachment {
  kind: "image" | "file";
  name: string;
  uri?: string;
}

export type ConversationShareBodyPart =
  | { kind: "text"; text: string }
  | { kind: "quote" | "pasted" | "slash"; label: string };

export interface ConversationShareWebViewColors {
  background: string;
  success?: string;
  warning?: string;
  danger?: string;
  surfaceElevated: string;
  border: string;
  codeSurface: string;
  inlineCode: string;
  surfaceChip: string;
  textPrimary: string;
  textSecondary: string;
  textTertiary: string;
  /** 「我的消息气泡颜色」;默认外观为 null,沿用 surfaceElevated / border。 */
  ownUserBubble?: { background: string; border: string } | null;
  dark?: boolean;
  syntax: NonNullable<SelectableMarkdownHtmlOptions["syntaxColors"]>;
}

export interface BuildConversationShareHtmlOptions {
  allShareableIds: readonly string[];
  characterSrc?: string;
  colors: ConversationShareWebViewColors;
  contentWidth: number;
  logoSrc?: string;
  selectedMessages: readonly ConversationShareMessage[];
}

/** 左右边距与聊天消息流一致(spacing.lg),同一屏宽下换行位置相同;上下留白给分享卡片。 */
export const CONVERSATION_SHARE_PADDING_X = spacing.lg;
export const CONVERSATION_SHARE_PADDING_Y = spacing.xl;
/** 气泡与 chip 描边对应聊天里的 StyleSheet.hairlineWidth。 */
export const CONVERSATION_SHARE_HAIRLINE = 0.5;

/** 使用聊天面板的视口（双栏时不是整个窗口），两种出图路径共用可读宽度。 */
export function buildConversationShareContentWidth(viewport: {
  width: number;
  height: number;
}): number {
  return Math.max(
    280,
    Math.round(
      buildMobileReadableViewportLayout({
        screenWidth: viewport.width,
        screenHeight: viewport.height,
      }).contentWidth,
    ),
  );
}

export function buildConversationShareHtml({
  allShareableIds,
  characterSrc,
  colors,
  contentWidth,
  logoSrc,
  selectedMessages,
}: BuildConversationShareHtmlOptions): string {
  const markdownOptions = buildConversationShareMarkdownOptions(colors);
  const messagesHtml: string[] = [];

  for (const { message, hadGap } of conversationShareRows(selectedMessages, allShareableIds)) {
    if (hadGap) {
      messagesHtml.push('<div class="share-gap" aria-hidden="true">⋯</div>');
    }
    messagesHtml.push(
      buildMessageHtml(
        message,
        markdownOptions,
        colors,
        contentWidth - CONVERSATION_SHARE_PADDING_X * 2,
      ),
    );
  }

  const messagesMarkup = messagesHtml.join("");
  const includeKatex = messagesMarkup.includes("data-latex=");
  const includeMermaid = messagesMarkup.includes("data-mermaid-source=");
  const markdownCss = buildSelectableMarkdownCss(markdownOptions);
  const width = Math.max(280, Math.round(contentWidth));
  const background = cssValue(colors.background);
  const logo = logoSrc
    ? `<img class="share-logo" src="${escapeAttribute(logoSrc)}" alt="">`
    : '<span class="share-wordmark">CINDY.</span>';
  const character = characterSrc
    ? `<img class="share-character" src="${escapeAttribute(characterSrc)}" alt="">`
    : "";

  return [
    "<!doctype html>",
    "<html>",
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no">',
    "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; font-src data:; object-src 'none'; base-uri 'none'; form-action 'none';\">",
    `<style id="share-style">${markdownCss}${buildConversationShareCss({ background, border: colors.border, ownUserBubble: colors.ownUserBubble ?? null, surfaceChip: colors.surfaceChip, surfaceElevated: colors.surfaceElevated, textPrimary: colors.textPrimary, textSecondary: colors.textSecondary, textTertiary: colors.textTertiary, width })}</style>`,
    "</head>",
    "<body>",
    `<main id="xdt-content" class="share-stage" data-share-background="${escapeAttribute(background)}">`,
    messagesMarkup,
    '<footer class="share-footer">',
    `<div class="share-lockup">${character}${logo}</div>`,
    "</footer>",
    "</main>",
    buildConversationShareRichContentScript({
      dark: colors.dark === true,
      includeKatex,
      includeMermaid,
    }),
    buildExportScript(),
    "</body>",
    "</html>",
  ].join("");
}

function buildMessageHtml(
  message: ConversationShareMessage,
  markdownOptions: SelectableMarkdownHtmlOptions,
  colors: ConversationShareWebViewColors,
  width: number,
): string {
  markdownOptions = {
    ...markdownOptions,
    imageSources: message.images ?? new Map(),
  };
  const texts = message.bodyParts
    ? message.bodyParts.flatMap((part) =>
        part.kind === "text" ? [part.text] : [],
      )
    : [message.body];
  if (message.secondaryBody) texts.push(message.secondaryBody);
  const visibleTexts = texts.map((text) =>
    conversationShareReadableBody(message, text),
  );
  // Redaction can consume image delimiters as well as URLs. Let the existing
  // SVG path own all image-bearing text that needs redaction, even when image
  // preparation failed; never parse damaged Markdown or expose its source URL.
  if (
    visibleTexts.some((text) => redactSensitiveText(text) !== text) &&
    visibleTexts.some((text) => collectMobileMarkdownImages(text).length > 0)
  ) {
    throw new Error("conversation-share-image-requires-svg");
  }
  const readable = conversationShareReadableBody(message, message.body);
  // Parse operations before redaction: changing a string inside JSON can invalidate the whole document.
  // Cross-node secrets still take the existing whole-message redaction fallback.
  if (readable !== redactSensitiveText(readable)) {
    message = { ...message, body: readable, richValues: undefined };
  }
  // Rich part keys are source offsets into the unmodified conversation body.
  const body =
    message.kind === "assistant"
      ? message.body
      : redactSensitiveText(message.body).trim();
  const renderBody = (source: string) =>
    message.kind === "assistant"
      ? splitRichAnswer(source)
          .map((part) => {
            if (part.kind === "markdown")
              return buildSelectableMarkdownFragmentHtml(
                redactSensitiveText(part.source).trim(),
                markdownOptions,
              );
            return conversationShareRichHtml(
              part.source,
              message.richValues?.[part.key],
              colors,
              width,
              (text) =>
                buildSelectableMarkdownFragmentHtml(text, markdownOptions),
              (text, left, top, available) =>
                layoutConversationShareRichBody(
                  {
                    ...message,
                    kind: "user",
                    body: text,
                    bodyParts: undefined,
                    secondaryBody: undefined,
                  },
                  colors,
                  left,
                  top,
                  available,
                ),
              message.images,
            );
          })
          .join("")
      : buildSelectableMarkdownFragmentHtml(source, markdownOptions);
  const secondaryBody = message.secondaryBody
    ? redactSensitiveText(message.secondaryBody).trim()
    : "";
  const bodyHtml = message.bodyParts
    ? buildBodyPartsHtml(message.bodyParts, markdownOptions)
    : body.trim()
      ? renderBody(body)
      : "";
  const secondaryHtml = secondaryBody ? renderBody(secondaryBody) : "";
  const attachmentsHtml = buildAttachmentsHtml(
    message.attachments ?? [],
    message.images,
  );
  // 与聊天气泡同一套疏密档:短消息上下更紧凑,带附件 / 补充说明时间距更大。
  const bubbleKind = conversationShareBubbleKind(message);
  const density = summarizeMessageBubblePresentation({
    attachmentCount: message.attachments?.length ?? 0,
    body: message.body,
    kind: bubbleKind,
    secondaryBody: message.secondaryBody,
  }).density;
  const ownBubbleClass =
    bubbleKind === "user" && message.ownUserBubble ? " share-bubble-own" : "";
  const bubbleHtml =
    bodyHtml || secondaryHtml
      ? [
          `<div class="share-bubble share-bubble-${bubbleKind} share-bubble-${density}${ownBubbleClass}">`,
          bodyHtml ? `<div class="share-bubble-body">${bodyHtml}</div>` : "",
          secondaryHtml
            ? `<div class="share-secondary">${secondaryHtml}</div>`
            : "",
          "</div>",
        ].join("")
      : "";
  return [
    `<article class="share-message share-message-${bubbleKind}" data-share-message-id="${escapeAttribute(message.clientId)}">`,
    attachmentsHtml,
    bubbleHtml,
    "</article>",
  ].join("");
}

function buildBodyPartsHtml(
  parts: readonly ConversationShareBodyPart[],
  markdownOptions: SelectableMarkdownHtmlOptions,
): string {
  const items = parts.flatMap((part) => {
    if (part.kind === "text") {
      const text = redactSensitiveText(part.text).trim();
      return text
        ? [
            `<div class="share-content-text">${buildSelectableMarkdownFragmentHtml(text, markdownOptions)}</div>`,
          ]
        : [];
    }
    const label = redactSensitiveText(part.label).trim();
    const icon =
      part.kind === "quote" ? "❝" : part.kind === "pasted" ? "▤" : "";
    const iconHtml = icon
      ? `<span class="share-inline-chip-icon" aria-hidden="true">${icon}</span>`
      : "";
    return label
      ? [
          `<span class="share-inline-chip share-inline-chip-${part.kind}">${iconHtml}<span class="share-inline-chip-label">${escapeHtml(label)}</span></span>`,
        ]
      : [];
  });
  return items.length > 0
    ? `<div class="share-inline-body">${items.join("")}</div>`
    : "";
}

function buildAttachmentsHtml(
  attachments: readonly ConversationShareAttachment[],
  images?: ConversationShareMessage["images"],
): string {
  if (attachments.length === 0) return "";
  const items = attachments.map((attachment) => {
    const name = redactSensitiveText(attachment.name).trim();
    const image =
      attachment.kind === "image" && attachment.uri
        ? images?.get(attachment.uri)
        : undefined;
    if (image?.uri.startsWith("data:image/")) {
      return `<img class="share-attachment-image" src="${escapeAttribute(image.uri)}" alt="${escapeAttribute(name)}">`;
    }
    return `<div class="share-attachment-chip share-attachment-chip-${attachment.kind}"><span class="share-attachment-icon" aria-hidden="true"></span><span class="share-attachment-label">${escapeHtml(name)}</span></div>`;
  });
  return `<div class="share-attachments">${items.join("")}</div>`;
}

function buildConversationShareMarkdownOptions(
  colors: ConversationShareWebViewColors,
): SelectableMarkdownHtmlOptions {
  return {
    bodyGap: spacing.lg,
    borderColor: colors.border,
    chipColor: colors.codeSurface,
    fontSize: typeScale.bodyLarge,
    inlineCodeColor: colors.inlineCode,
    lineHeight: lineHeight.bodyLarge,
    mutedColor: colors.textSecondary,
    syntaxColors: colors.syntax,
    textColor: colors.textPrimary,
  };
}

function buildConversationShareCss({
  background,
  border,
  ownUserBubble,
  surfaceChip,
  surfaceElevated,
  textPrimary,
  textSecondary,
  textTertiary,
  width,
}: {
  background: string;
  border: string;
  ownUserBubble: { background: string; border: string } | null;
  surfaceChip: string;
  surfaceElevated: string;
  textPrimary: string;
  textSecondary: string;
  textTertiary: string;
  width: number;
}): string {
  // 尺寸与间距照搬聊天消息流(MessageRenderer):同屏宽下换行、气泡与附件一致。
  const layout = buildMessageContentLayout({ screenWidth: width });
  const bodyGap = spacing.lg;
  return `
    html, body {
      margin: 0;
      padding: 0;
      background: ${background};
      color: ${cssValue(textPrimary)};
      overflow: visible;
    }
    #xdt-content.share-stage {
      box-sizing: border-box;
      display: flex;
      flex-direction: column;
      width: ${width}px;
      min-width: ${width}px;
      padding: ${CONVERSATION_SHARE_PADDING_Y}px ${CONVERSATION_SHARE_PADDING_X}px;
      background: ${background};
      color: ${cssValue(textPrimary)};
      gap: ${spacing.lg}px;
      overflow: visible;
    }
    .share-message {
      display: flex;
      flex-direction: column;
      gap: 2px;
      width: 100%;
      min-width: 0;
    }
    .share-message-user { align-items: flex-end; }
    .share-message-assistant { align-items: flex-start; }
    .share-attachments {
      display: flex;
      flex-direction: column;
      gap: ${layout.attachmentGap}px;
      max-width: 100%;
      margin-bottom: ${spacing.xs}px;
    }
    .share-message-user .share-attachments { align-items: flex-end; }
    .share-message-assistant .share-attachments { align-items: flex-start; }
    .share-attachment-image {
      display: block;
      max-width: ${layout.attachmentImageMaxWidth}px;
      max-height: ${layout.attachmentImageMaxHeight}px;
      object-fit: contain;
      border-radius: ${radius.container}px;
    }
    .share-attachment-chip {
      box-sizing: border-box;
      display: flex;
      align-items: center;
      gap: ${spacing.xs}px;
      min-height: ${layout.fileChipMinHeight}px;
      max-width: ${layout.fileChipMaxWidth}px;
      padding: 0 ${spacing.sm}px;
      border-radius: ${radius.pill}px;
      background: ${cssValue(surfaceChip)};
      color: ${cssValue(textPrimary)};
      font-size: ${typeScale.caption}px;
      font-weight: 500;
      line-height: ${lineHeight.caption}px;
    }
    .share-attachment-icon {
      position: relative;
      box-sizing: border-box;
      width: 15px;
      height: 17px;
      flex: 0 0 15px;
      margin: 0 ${(layout.fileChipIconWidth - 15) / 2}px;
      border: 1.5px solid ${cssValue(textSecondary)};
      border-radius: 3px;
    }
    .share-attachment-chip-image .share-attachment-icon::before {
      content: "";
      position: absolute;
      left: 3px;
      right: 3px;
      bottom: 3px;
      height: 5px;
      border-left: 1.5px solid ${cssValue(textSecondary)};
      border-bottom: 1.5px solid ${cssValue(textSecondary)};
      transform: skewY(-30deg);
    }
    .share-attachment-label {
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .share-bubble {
      box-sizing: border-box;
      min-width: 0;
      display: flex;
      flex-direction: column;
      gap: ${spacing.xs}px;
    }
    .share-bubble-compact { gap: 6px; }
    .share-bubble-rich { gap: ${spacing.sm}px; }
    .share-bubble-user {
      max-width: 86%;
      padding: ${spacing.md}px;
      border: ${CONVERSATION_SHARE_HAIRLINE}px solid ${cssValue(border)};
      border-radius: ${radius.container}px;
      background: ${cssValue(surfaceElevated)};
    }
    .share-bubble-user.share-bubble-compact {
      padding: ${spacing.sm}px ${spacing.md}px;
    }
    ${
      ownUserBubble
        ? `.share-bubble-own {
      border-color: ${cssValue(ownUserBubble.border)};
      background: ${cssValue(ownUserBubble.background)};
    }`
        : ""
    }
    .share-bubble-assistant {
      width: 100%;
      padding: ${spacing.xs}px 0;
    }
    .share-secondary {
      color: ${cssValue(textSecondary)};
    }
    /* 聊天正文按原文换行(RN Text 保留段内换行),HTML 默认会把它折叠成空格。 */
    #xdt-content p, #xdt-content h1, #xdt-content h2, #xdt-content h3,
    #xdt-content h4, #xdt-content h5, #xdt-content h6,
    #xdt-content blockquote, #xdt-content .list-text {
      white-space: pre-wrap;
    }
    .share-bubble-body, .share-secondary, .share-content-text {
      display: flex;
      flex-direction: column;
      gap: ${bodyGap}px;
    }
    .share-inline-body {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: ${spacing.xs}px;
      max-width: 100%;
    }
    .share-content-text {
      flex-basis: 100%;
      min-width: 0;
      max-width: 100%;
    }
    .share-inline-chip {
      box-sizing: border-box;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      max-width: 240px;
      padding: 2px ${spacing.sm}px;
      border: ${CONVERSATION_SHARE_HAIRLINE}px solid ${cssValue(border)};
      border-radius: ${radius.pill}px;
      background: ${cssValue(surfaceChip)};
      color: ${cssValue(textPrimary)};
      font-size: ${typeScale.caption}px;
      line-height: ${lineHeight.bodySmall}px;
    }
    .share-inline-chip-icon {
      flex: 0 0 auto;
      color: ${cssValue(textSecondary)};
      font-size: 13px;
      line-height: 16px;
    }
    .share-inline-chip-label {
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    #xdt-content table {
      display: table;
      table-layout: fixed;
      width: 100%;
      max-width: 100%;
      overflow: visible;
    }
    #xdt-content th, #xdt-content td {
      min-width: 0;
      overflow-wrap: anywhere;
    }
    #xdt-content pre {
      width: 100%;
      min-width: 0;
      max-width: 100%;
      overflow: visible;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
    }
    .share-gap {
      width: 100%;
      color: ${cssValue(textTertiary)};
      font-size: 16px;
      line-height: 16px;
      letter-spacing: 4px;
      text-align: center;
      opacity: 0.58;
    }
    .share-footer {
      display: flex;
      align-items: center;
      flex-direction: column;
      gap: 6px;
      padding-top: 36px;
    }
    .share-lockup {
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      min-height: 28px;
    }
    .share-character {
      width: 22px;
      height: 22px;
      flex: 0 0 22px;
      object-fit: cover;
      border-radius: 6px;
    }
    .share-logo {
      width: auto;
      height: 18px;
      max-height: 18px;
      border-radius: 0;
    }
    .share-wordmark {
      color: ${cssValue(textPrimary)};
      font-size: 18px;
      font-weight: 500;
      letter-spacing: 1px;
    }
    .share-mermaid {
      width: 100%;
      overflow: visible;
    }
    .share-mermaid svg {
      display: block;
      width: 100%;
      height: auto;
      max-width: none;
    }
  `;
}

function buildConversationShareRichContentScript({
  dark,
  includeKatex,
  includeMermaid,
}: {
  dark: boolean;
  includeKatex: boolean;
  includeMermaid: boolean;
}): string {
  if (!includeKatex && !includeMermaid) {
    return "<script>window.__cindyConversationShareRichContentReady = true;</script>";
  }
  const mermaidTheme = dark ? "dark" : "default";
  const renderKatexJs = [
    'document.querySelectorAll("[data-latex]").forEach(function (element) {',
    "  try {",
    '    window.katex.render(element.getAttribute("data-latex") || "", element, {',
    '      displayMode: element.hasAttribute("data-katex-display"),',
    "      throwOnError: false,",
    '      strict: "ignore",',
    "    });",
    "  } catch (error) { /* 保留公式源码 */ }",
    "});",
    "clearTimeout(mathFallback);",
    "mathDone = true;",
    "maybeReady();",
  ].join("");
  const katexLoader = includeKatex
    ? buildKatexLoaderJs(
        renderKatexJs,
        "clearTimeout(mathFallback); mathDone = true; maybeReady();",
      )
    : "";
  const mermaidRenderer = includeMermaid
    ? `
  function renderMermaidNodes() {
    try {
      window.mermaid.initialize({
        startOnLoad: false,
        securityLevel: 'strict',
        theme: '${mermaidTheme}',
        fontFamily: 'inherit',
        flowchart: { useMaxWidth: false, htmlLabels: false },
        sequence: { useMaxWidth: false },
        class: { useMaxWidth: false },
        state: { useMaxWidth: false },
        er: { useMaxWidth: false },
        gantt: { useMaxWidth: false, useWidth: 760 },
        journey: { useMaxWidth: false },
        pie: { useMaxWidth: false },
      });
    } catch (error) {
      mermaidDone = true;
      maybeReady();
      return;
    }

    var jobs = Array.prototype.map.call(mermaidNodes, function (node, index) {
      var source = node.getAttribute('data-mermaid-source') || '';
      var repaired = node.getAttribute('data-mermaid-repaired-source') || '';
      function renderSource(value) {
        return window.mermaid.parse(value).then(function () {
          return window.mermaid.render('cindy-share-mermaid-' + index, value);
        });
      }
      return renderSource(source).catch(function () {
        return repaired ? renderSource(repaired) : Promise.reject(new Error('mermaid-render-failed'));
      }).then(function (rendered) {
        var replacement = document.createElement('div');
        replacement.className = 'share-mermaid';
        replacement.innerHTML = rendered.svg;
        var pre = node.closest('pre');
        if (pre) pre.replaceWith(replacement);
      }).catch(function () {
        return undefined;
      });
    });
    Promise.all(jobs).then(function () {
      mermaidDone = true;
      maybeReady();
    });
  }
`
    : "";
  const katexSetup = includeKatex
    ? `
  if (!mathDone) {
    var mathFallback = setTimeout(function () {
      mathDone = true;
      maybeReady();
    }, 13000);
    ${katexLoader}
  }
`
    : "";
  const mermaidSetup = includeMermaid
    ? `
  if (!mermaidDone) {
    ${buildMermaidLoaderJs(
      "renderMermaidNodes();",
      "mermaidDone = true; maybeReady();",
    )}
  }
`
    : "";

  return `<script>
(function () {
  var mathNodes = ${includeKatex ? "document.querySelectorAll('[data-latex]')" : "[]"};
  var mermaidNodes = ${includeMermaid ? "document.querySelectorAll('[data-mermaid-source]')" : "[]"};
  var mathDone = mathNodes.length === 0;
  var mermaidDone = mermaidNodes.length === 0;
  var ready = false;
  window.__cindyConversationShareRichContentReady = false;

  function maybeReady() {
    if (!ready && mathDone && mermaidDone) {
      ready = true;
      // A PNG cannot scroll. Fit unbreakable formulae after fonts settle, before
      // the native snapshot measures the stage (which requires a fixed width).
      Promise.resolve(document.fonts && document.fonts.ready).then(function () {
        document.querySelectorAll('.katex').forEach(function (formula) {
          var parent = formula.closest('[data-latex]');
          if (!parent) return;
          var available = parent.clientWidth || parent.parentElement.clientWidth;
          var width = Math.max(formula.scrollWidth, formula.getBoundingClientRect().width);
          if (available > 0 && width > available) formula.style.zoom = String(available / width);
        });
        window.__cindyConversationShareRichContentReady = true;
      });
    }
  }

  ${mermaidRenderer}
  ${katexSetup}
  ${mermaidSetup}

  maybeReady();
})();
</script>`;
}

function buildExportScript(): string {
  return `<script>
(function () {
  var maxOutputPixels = 12000000;
  var maxSourcePixels = 12000000;
  function post(payload) {
    if (window.ReactNativeWebView) window.ReactNativeWebView.postMessage(JSON.stringify(payload));
  }
  function waitForRichContent() {
    if (window.__cindyConversationShareRichContentReady === true) return Promise.resolve();
    return new Promise(function (resolve) {
      var deadline = Date.now() + 14000;
      function check() {
        if (window.__cindyConversationShareRichContentReady === true || Date.now() >= deadline) {
          resolve();
          return;
        }
        setTimeout(check, 25);
      }
      check();
    });
  }
  function waitForImages() {
    var images = Array.prototype.slice.call(document.images);
    return Promise.all(images.map(function (image) {
      var loaded = image.complete
        ? Promise.resolve()
        : new Promise(function (resolve) {
          image.addEventListener('load', resolve, { once: true });
          image.addEventListener('error', resolve, { once: true });
        });
      return loaded.then(function () {
        return image.decode ? image.decode().catch(function () {}) : undefined;
      });
    }));
  }
  function waitForFonts() {
    if (!document.fonts || !document.fonts.ready) return Promise.resolve();
    return Promise.resolve(document.fonts.ready).catch(function () {});
  }
  function removeExternalImages(stage) {
    Array.prototype.slice.call(stage.querySelectorAll('img')).forEach(function (image) {
      var src = image.getAttribute('src') || '';
      if (!src.startsWith('data:')) {
        var replacement = document.createTextNode(image.getAttribute('alt') || '');
        image.replaceWith(replacement);
      }
    });
  }
  window.__cindyConversationShareExportPng = function (id, scale) {
    var stage = document.getElementById('xdt-content');
    if (!stage) {
      post({ type: 'conversation-share-export', id: id, ok: false, error: 'stage-not-found' });
      return;
    }
    removeExternalImages(stage);
    waitForRichContent().then(waitForImages).then(waitForFonts).then(function () {
      var rect = stage.getBoundingClientRect();
      var width = Math.max(stage.scrollWidth, Math.ceil(rect.width));
      var height = Math.max(stage.scrollHeight, Math.ceil(rect.height));
      if (width * height > maxSourcePixels) throw new Error('conversation-share-content-too-large');
      var requestedScale = Math.max(Number(scale) || 1, 0.25);
      var maxScale = Math.sqrt(maxOutputPixels / Math.max(1, width * height));
      var effectiveScale = Math.min(requestedScale, maxScale);
      var outputWidth = Math.max(1, Math.ceil(width * effectiveScale));
      var outputHeight = Math.max(1, Math.ceil(height * effectiveScale));
      var styles = Array.prototype.map.call(
        document.querySelectorAll('style'),
        function (style) { return style.textContent || ''; },
      ).join('\\n');
      var markup = new XMLSerializer().serializeToString(stage);
      var svg = '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="' + outputWidth + '" height="' + outputHeight + '" viewBox="0 0 ' + width + ' ' + height + '">' +
        '<foreignObject width="100%" height="100%"><div xmlns="http://www.w3.org/1999/xhtml" style="width:' + width + 'px;background:' + stage.getAttribute('data-share-background') + '"><style>' + styles + '</style>' + markup + '</div></foreignObject></svg>';
      var image = new Image();
      image.onload = function () {
        try {
          var canvas = document.createElement('canvas');
          canvas.width = outputWidth;
          canvas.height = outputHeight;
          var context = canvas.getContext('2d');
          if (!context) throw new Error('canvas-context-missing');
          context.fillStyle = stage.getAttribute('data-share-background') || '#ffffff';
          context.fillRect(0, 0, outputWidth, outputHeight);
          context.drawImage(image, 0, 0, outputWidth, outputHeight);
          var dataUrl = canvas.toDataURL('image/png');
          post({ type: 'conversation-share-export', id: id, ok: true, base64: dataUrl.slice('data:image/png;base64,'.length) });
        } catch (error) {
          post({ type: 'conversation-share-export', id: id, ok: false, error: String(error && error.message || error) });
        }
      };
      image.onerror = function () {
        post({ type: 'conversation-share-export', id: id, ok: false, error: 'svg-decode-failed' });
      };
      try {
        image.src = 'data:image/svg+xml;base64,' + btoa(unescape(encodeURIComponent(svg)));
      } catch (error) {
        post({ type: 'conversation-share-export', id: id, ok: false, error: String(error && error.message || error) });
      }
    }).catch(function (error) {
      post({ type: 'conversation-share-export', id: id, ok: false, error: String(error && error.message || error) });
    });
  };
  post({ type: 'conversation-share-ready' });
})();
</script>`;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function escapeAttribute(value: string): string {
  return escapeHtml(value).replace(/`/g, "&#96;");
}

function cssValue(value: string): string {
  return value.replace(/[;<>]/g, "");
}
