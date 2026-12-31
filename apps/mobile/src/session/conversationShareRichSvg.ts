import { shareTextGraphemes } from "./conversationShareGraphemes";
import { splitRichAnswer } from "@cindy/maker-shared/rich-answer";
import {
  layoutConversationShareRichAnswer,
  type ShareVector,
} from "./conversationShareRichAnswer";
import { latexToUnicodeApproximation } from "@cindy/maker-shared/math-markdown";
import { i18n } from "@/i18n";
import { tokenizeCode } from "@/session/codeHighlight";
import {
  mobileMarkdownInlineHasMark,
  mobileMarkdownListMarkerText,
  parseMobileMarkdown,
  type MobileMarkdownBlock,
  type MobileMarkdownInline,
} from "@/session/messageMarkdown";
import type {
  ConversationShareImage,
  ConversationShareMessage,
  ConversationShareWebViewColors,
} from "@/session/conversationShareWebViewHtml";
import type {
  ConversationShareSvgLayout,
  ConversationShareSvgTextBlock,
} from "@/session/conversationShareSvgLayout";
import { typeScale, lineHeight, spacing, radius } from "@/theme/tokens";

export interface ShareSvgRect {
  x: number;
  y: number;
  width: number;
  height: number;
  fill: string;
  stroke?: string;
  rx?: number;
}

type Run = Pick<
  ConversationShareSvgTextBlock,
  "color" | "bold" | "italic" | "decoration" | "monospace"
> & { text: string };

const joinedEmoji = (() => {
  try {
    return new RegExp("^\\p{RGI_Emoji_ZWJ_Sequence}$", "v");
  } catch {
    return undefined;
  }
})();

const validFlagEmoji = (() => {
  try {
    return new RegExp("^\\p{RGI_Emoji_Flag_Sequence}$", "v");
  } catch {
    return undefined;
  }
})();

export function conservativeArialGlyphWidthEm(grapheme: string, monospace = false): number {
  if (!grapheme.includes("\u200D")) return componentWidthEm(grapheme, monospace);
  if (joinedEmoji?.test(grapheme)) return 1;
  let width = 0;
  for (const part of grapheme.split("\u200D")) {
    if (part) width += componentWidthEm(part, monospace);
  }
  return width;
}

function componentWidthEm(grapheme: string, monospace: boolean): number {
  const emojiModifiers = grapheme.match(/\p{Emoji_Modifier}/gu);
  if (emojiModifiers) {
    const hasModifierBase = /^\p{Emoji_Modifier_Base}/u.test(grapheme);
    const base = grapheme.replace(/\p{Emoji_Modifier}/gu, "");
    const extraModifiers = emojiModifiers.length - (hasModifierBase ? 1 : 0);
    return (base ? componentWidthEm(base, monospace) : 0) + Math.max(0, extraModifiers);
  }
  const regionalIndicators = grapheme.match(/[\u{1F1E6}-\u{1F1FF}]/gu);
  if (regionalIndicators && regionalIndicators.length >= 2) {
    return validFlagEmoji?.test(grapheme) ? 1 : regionalIndicators.length;
  }
  if (grapheme.length > 1 && /[\p{Mc}\u0E33\u0EB3]/u.test(grapheme)) {
    const spacingMarks = grapheme.normalize("NFD").match(/[\p{Mc}\u0E33\u0EB3]/gu);
    return 1 + (spacingMarks?.length ?? 0);
  }
  if (grapheme.codePointAt(0)! > 0x7f || grapheme.includes("\u20e3")) return 1;
  if (monospace) return 0.62;
  const character = grapheme[0];
  if (character === " ") return 0.33;
  if (character === "@") return 1.05;
  if ("W%".includes(character)) return 1;
  if ("Mm".includes(character)) return 0.9;
  if ("CGOQw".includes(character)) return 0.82;
  if ("ABDGHKNRUVXY&".includes(character)) return 0.75;
  if ("EFLPSTZ".includes(character)) return 0.68;
  if ("0123456789#?$+=<>^_~abdeghnopqu".includes(character)) return 0.62;
  if ("Jckrsvxyz".includes(character)) return 0.55;
  if ("(){}[]ft*".includes(character)) return 0.4;
  if (`!"',.:;\`il|/\\-`.includes(character)) return 0.36;
  return 0.68;
}

export function layoutConversationShareRichBody(
  message: ConversationShareMessage,
  colors: ConversationShareWebViewColors,
  x: number,
  y: number,
  width: number,
  resolveMermaid?: (source: string) => ConversationShareImage | undefined,
) {
  const textBlocks: ConversationShareSvgTextBlock[] = [];
  const rectangles: ShareSvgRect[] = [];
  const images: ConversationShareSvgLayout["images"] = [];
  const vectors: ShareVector[] = [];
  let cursor = y;
  const gap = spacing.lg;

  function text(
    runs: Run[],
    left: number,
    top: number,
    available: number,
    size: number = typeScale.bodyLarge,
    leading: number = lineHeight.bodyLarge,
  ): number {
    if (available <= 0) return 0;
    size = Math.min(size, available / (1.05 * 1.08));
    let dx = 0;
    let dy = 0;
    let hasText = false;
    for (const run of runs) {
      let fragment = "";
      let fragmentX = dx;
      const flush = (fontSize = size) => {
        if (!fragment) return;
        const { text: _text, ...style } = run;
        textBlocks.push({
          ...style,
          fontSize,
          lineHeight: leading,
          lines: [fragment],
          x: left + fragmentX,
          y: top + dy + fontSize,
        });
        fragment = "";
      };
      for (const char of shareTextGraphemes(
        run.text.replace(/\r\n?/g, "\n").replace(/\t/g, "    "),
      )) {
        const units = conservativeArialGlyphWidthEm(char, run.monospace) * (run.bold ? 1.08 : 1);
        const advance = units * size;
        if (char === "\n" || (dx > 0 && dx + advance > available)) {
          flush();
          dx = 0;
          dy += leading;
          fragmentX = 0;
          if (char === "\n") {
            hasText = true;
            continue;
          }
        }
        if (!fragment) fragmentX = dx;
        fragment += char;
        if (advance > available) flush(available / units);
        dx += Math.min(advance, available);
        hasText = true;
      }
      flush();
    }
    return hasText ? dy + leading : 0;
  }

  function inlines(
    items: readonly MobileMarkdownInline[],
    left: number,
    top: number,
    available: number,
    size: number = typeScale.bodyLarge,
    leading: number = lineHeight.bodyLarge,
    bold = false,
  ): number {
    let height = 0;
    let runs: Run[] = [];
    const flush = () => {
      height += text(runs, left, top + height, available, size, leading);
      runs = [];
    };
    for (const inline of items) {
      const image =
        inline.type === "image" ? message.images?.get(inline.url) : undefined;
      if (image) {
        flush();
        const scale = Math.min(1, available / image.width, 320 / image.height);
        images.push({
          uri: image.uri,
          x: left,
          y: top + height,
          width: image.width * scale,
          height: image.height * scale,
        });
        height += image.height * scale + 5;
        continue;
      }
      runs.push({
        text:
          inline.type === "image"
            ? inline.alt.trim() || i18n.t("message.renderer.imageFallbackTitle")
            : inline.type === "math"
              ? latexToUnicodeApproximation(inline.text)
              : inline.text,
        color: inline.type === "code" ? colors.inlineCode : colors.textPrimary,
        bold: bold || mobileMarkdownInlineHasMark(inline, "strong"),
        italic: mobileMarkdownInlineHasMark(inline, "emphasis"),
        monospace: inline.type === "code",
        decoration: mobileMarkdownInlineHasMark(inline, "strikethrough")
          ? "line-through"
          : inline.type === "link"
            ? "underline"
            : undefined,
      });
    }
    flush();
    return height;
  }

  function block(value: MobileMarkdownBlock) {
    const diagram = value.type === "mermaid" ? resolveMermaid?.(value.text) : undefined;
    if (diagram && value.type === "mermaid") {
      const scale = Math.min(width / diagram.width, 320 / diagram.height, 1);
      const height = diagram.height * scale;
      images.push({ uri: diagram.uri, mermaidSource: value.text, x, y: cursor, width: diagram.width * scale, height });
      cursor += height;
    } else if (value.type === "table") {
      const rows = [value.header, ...value.rows.map((row) => row.cells)];
      const columns = Math.max(...rows.map((row) => row.length), 1);
      const cellWidth = width / columns;
      const padding = Math.min(8, cellWidth / 8);
      rows.forEach((row, rowIndex) => {
        const top = cursor;
        let height = lineHeight.body + padding * 2;
        for (let column = 0; column < columns; column++) {
          height = Math.max(
            height,
            padding * 2 +
              inlines(
                row[column] ?? [],
                x + column * cellWidth + padding,
                top + padding,
                cellWidth - padding * 2,
                typeScale.footnote,
                lineHeight.bodySmall,
                rowIndex === 0,
              ),
          );
        }
        for (let column = 0; column < columns; column++) {
          rectangles.push({
            x: x + column * cellWidth,
            y: top,
            width: cellWidth,
            height,
            fill: rowIndex === 0 ? colors.surfaceChip : "none",
            stroke: colors.border,
          });
        }
        cursor += height;
      });
    } else if (
      value.type === "code" ||
      value.type === "mermaid" ||
      value.type === "svg" ||
      value.type === "math"
    ) {
      const top = cursor;
      const runs =
        value.type === "code" || value.type === "svg"
          ? tokenizeCode(value.text, value.language).map((token) => ({
              text: token.text,
              color:
                token.kind === "plain"
                  ? colors.textPrimary
                  : (colors.syntax[token.kind] ?? colors.textPrimary),
              monospace: true,
            }))
          : [
              {
                text:
                  value.type === "math"
                    ? latexToUnicodeApproximation(value.text)
                    : value.text,
                color: colors.textPrimary,
                monospace: true,
              },
            ];
      cursor +=
        12 +
        text(
          runs,
          x + 12,
          cursor + 12,
          width - 24,
          typeScale.footnote,
          lineHeight.bodySmall,
        ) +
        12;
      rectangles.push({
        x,
        y: top,
        width,
        height: cursor - top,
        fill: colors.codeSurface,
        stroke: colors.border,
        rx: radius.container,
      });
    } else if (value.type === "blockquote") {
      const height = inlines(value.inlines, x + 12, cursor, width - 12);
      rectangles.push({ x, y: cursor, width: 2, height, fill: colors.border });
      cursor += height;
    } else if (value.type === "list_item") {
      const marker =
        typeof value.checked === "boolean"
          ? `${value.ordered ? `${value.marker} ` : ""}${value.checked ? "☑" : "☐"}`
          : value.depth ? mobileMarkdownListMarkerText(value).trim() : value.marker;
      const indent = (value.depth ?? 0) * typeScale.bodyLarge;
      const markerUnits = Array.from(marker).reduce(
        (sum, character) => sum + conservativeArialGlyphWidthEm(character),
        0,
      );
      const markerWidth = Math.max(
        spacing.xl,
        markerUnits * typeScale.bodyLarge + spacing.sm,
      );
      text(
        [{ text: marker, color: colors.textPrimary }],
        x + indent,
        cursor,
        markerWidth,
      );
      cursor += Math.max(
        lineHeight.body,
        inlines(value.inlines, x + indent + markerWidth, cursor, Math.max(1, width - indent - markerWidth)),
      );
    } else if (value.type === "carousel") {
      for (const slide of value.slides) {
        slide.forEach(block);
      }
      return;
    } else {
      const heading = value.type === "heading";
      const size = heading
        ? value.level === 1
          ? typeScale.title
          : value.level === 2
            ? typeScale.subtitle
            : typeScale.body
        : typeScale.bodyLarge;
      cursor += inlines(
        value.inlines,
        x,
        cursor,
        width,
        size,
        heading ? lineHeight.listTitle : lineHeight.bodyLarge,
        heading,
      );
    }
    cursor += gap;
  }

  const markdown = (source: string) => {
    if (message.kind !== "assistant") {
      parseMobileMarkdown(source).forEach(block);
      return;
    }
    for (const part of splitRichAnswer(source)) {
      if (part.kind === "markdown") {
        parseMobileMarkdown(part.source).forEach(block);
        continue;
      }
      const layout = layoutConversationShareRichAnswer(
        part.source,
        message.richValues?.[part.key],
        colors,
        x,
        cursor,
        width,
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
            resolveMermaid,
          ),
        message.images,
      );
      textBlocks.push(...layout.textBlocks);
      rectangles.push(...layout.rectangles);
      images.push(...layout.images);
      vectors.push(...layout.vectors);
      cursor += layout.height + gap;
    }
  };
  if (message.bodyParts) {
    for (const part of message.bodyParts) {
      if (part.kind === "text") markdown(part.text);
      else {
        cursor +=
          text(
            [{ text: part.label, color: colors.textSecondary }],
            x,
            cursor,
            width,
          ) + gap;
      }
    }
  } else markdown(message.body);
  if (message.secondaryBody) markdown(message.secondaryBody);
  return {
    textBlocks,
    rectangles,
    images,
    vectors,
    height: Math.max(0, cursor - y - gap),
  };
}
