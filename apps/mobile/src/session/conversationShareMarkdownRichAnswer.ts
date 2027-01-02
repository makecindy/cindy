import {
  RICH_TEXT_WIDTH,
  RICH_WIDTH,
  RichAnswerStream,
  splitRichAnswer,
  richAwaitedResults,
  richChart,
  richDisplay,
  richHidden,
  richLabel,
  richLaidOut,
  richMarkdown,
  richMarks,
  richMediaSource,
  richOpenTarget,
  richOptions,
  richRange,
  richReadsAwaited,
  richRepeat,
  richRepeatScope,
  richResolvedValues,
  richSafeUrl,
  richShownLayout,
  richSteps,
  richString,
  richTableMarkdown,
  richVector,
  richWithWidth,
  type RichNode,
  type RichPalette,
  type RichStepStatus,
  type RichValues,
} from "@cindy/maker-shared/rich-answer";
import { isPortableHttpMediaUrl } from "@/session/conversationSharePortableUrl";
import type { ConversationShareMessage } from "@/session/conversationShareWebViewHtml";

const STEP_MARKS: Record<RichStepStatus, string> = {
  done: "✓",
  current: "●",
  pending: "○",
  failed: "✕",
};

const DEFAULT_VECTOR_PALETTE: RichPalette = {
  primary: "currentColor",
  secondary: "currentColor",
  tertiary: "currentColor",
  border: "currentColor",
  success: "currentColor",
  warning: "currentColor",
  danger: "currentColor",
};

const SHOWN_LAYOUT_KINDS = new Set(["stack", "row", "grid", "group", "tabs"]);

function richNodeTitle(node: RichNode): string {
  return (
    richString(node, "label") ||
    (node.kind === "icon" ? richString(node, "name") : "")
  );
}

function formatMarkdownLinkDestination(url: string): string {
  const safe = url.replace(/[\n\r<>]/g, "");
  return /[()\s]/.test(safe) ? `<${safe}>` : safe;
}

function visibleRichChildren(node: RichNode, values: RichValues): string[] {
  const current = values[richString(node, "bind", node.id)];
  if (node.kind === "details" && !current) return [];
  if (node.kind === "tabs") {
    return [
      node.children.includes(String(current))
        ? String(current)
        : node.children[0],
    ].filter((id): id is string => !!id);
  }
  return node.children;
}

export function conversationShareMarkdownRichBody(
  message: ConversationShareMessage,
  source: string,
): string {
  if (message.kind !== "assistant") return source;
  return splitRichAnswer(source)
    .map((part) => {
      if (part.kind !== "rich") return part.source;
      const doc = new RichAnswerStream().update(part.source, true);
      const edited = message.richValues?.[part.key];
      const initialValues =
        edited?.[RICH_WIDTH] === undefined
          ? richWithWidth(edited ?? {}, RICH_TEXT_WIDTH)
          : edited;
      const rootValues = richResolvedValues(doc, initialValues);
      const awaited = richAwaitedResults(doc, rootValues);
      const visit = (id: string, values: RichValues = rootValues): string => {
        const found = doc.nodes.get(id);
        if (!found) return "";
        const laidOut = richLaidOut(found, values);
        if (richHidden(laidOut) || richReadsAwaited(laidOut, awaited)) return "";
        const node = SHOWN_LAYOUT_KINDS.has(laidOut.kind)
          ? richShownLayout(laidOut, (child) => {
              const item = doc.nodes.get(child);
              if (!item) return false;
              const shown = richLaidOut(item, values);
              return (
                richHidden(shown)
                || (laidOut.kind !== "tabs" && richReadsAwaited(shown, awaited))
              );
            })
          : laidOut;
        const caption = richString(node, "caption");

        if (node.kind === "repeat") {
          const { items, as } = richRepeat(node, values);
          const repeated = items.length
            ? items.map((item, index) =>
                node.children
                  .map((child) =>
                    visit(child, richRepeatScope(values, as, item, index, items.length)),
                  )
                  .filter(Boolean)
                  .join("\n"),
              )
            : [richString(node, "empty")];
          return [richString(node, "label"), ...repeated, caption]
            .filter(Boolean)
            .join("\n\n");
        }

        if (node.kind === "annotate") {
          const src = richMediaSource(node, values);
          const safeSrc = src ? src.replace(/[\n\r<>]/g, "") : "";
          const alt = richString(node, "alt", richString(node, "label")).replace(
            /[\[\]\\\n\r]/g,
            "",
          );
          const header = safeSrc
            ? `![${alt}](<${safeSrc}>)`
            : richString(node, "label", richString(node, "alt"));
          const marks = richMarks(values[richString(node, "bind", node.id)]).map(
            (mark) => `${mark.id}${mark.note ? ` ${mark.note}` : ""}`,
          );
          return [header, ...marks, caption].filter(Boolean).join("\n");
        }

        if (node.kind === "button") {
          const url = richOpenTarget(node, values);
          const link = url
            ? `[${richString(node, "label", richString(node, "text")) || url}](${formatMarkdownLinkDestination(url)})`
            : "";
          return [link, caption].filter(Boolean).join("\n");
        }

        if (node.kind === "image" || node.kind === "video" || node.kind === "audio") {
          const src = richMediaSource(node, values);
          const safeSrc = src ? src.replace(/[\n\r<>]/g, "") : "";
          const alt = richString(node, "alt", richString(node, "label")).replace(
            /[\[\]\\\n\r]/g,
            "",
          );
          let media = alt;
          if (node.kind === "image" && safeSrc) {
            media = `![${alt}](<${safeSrc}>)`;
          } else if (node.kind !== "image" && /^https?:\/\//i.test(safeSrc)) {
            const webUrl = richSafeUrl(safeSrc);
            if (webUrl && isPortableHttpMediaUrl(webUrl)) {
              media = `[${alt || webUrl}](${formatMarkdownLinkDestination(webUrl)})`;
            }
          }
          return [media, caption].filter(Boolean).join("\n");
        }

        const md = richMarkdown(node);
        if (md !== null) {
          return [md, caption].filter(Boolean).join("\n");
        }

        if (node.kind === "table") {
          return [richTableMarkdown(node, values), caption]
            .filter(Boolean)
            .join("\n\n");
        }

        if (node.kind === "steps") {
          const stepLines = [
            richString(node, "label"),
            ...richSteps(node, values).map(
              (step) =>
                `${STEP_MARKS[step.status]} ${step.label}${step.detail ? ` · ${step.detail}` : ""}`,
            ),
          ]
            .filter(Boolean)
            .join("\n");
          return [stepLines, caption].filter(Boolean).join("\n\n");
        }

        if (node.kind === "divider") return "---";

        if (node.kind === "heading") {
          const headingText = richLabel(node, values);
          if (!headingText.trim()) return caption;
          const rawLevel = node.props.level;
          const level =
            typeof rawLevel === "number"
            && Number.isInteger(rawLevel)
            && rawLevel >= 1
            && rawLevel <= 6
              ? rawLevel
              : 3;
          return [`${"#".repeat(level)} ${headingText}`, caption]
            .filter(Boolean)
            .join("\n\n");
        }

        if (node.kind === "text") {
          return [richLabel(node, values), caption].filter(Boolean).join("\n\n");
        }

        if (node.kind === "stat") {
          const label = richString(node, "label");
          const val = richLabel(node, values);
          return [label ? `${label}: ${val}` : val, caption]
            .filter(Boolean)
            .join("\n\n");
        }

        if (node.kind === "chart") {
          const chartLines = [
            richString(node, "label"),
            ...richChart(node, values).map(
              (item) => `${item.label}: ${item.value}`,
            ),
          ]
            .filter(Boolean)
            .join("\n");
          return [chartLines, caption].filter(Boolean).join("\n\n");
        }

        if (node.kind === "badge") {
          const label = richString(node, "label");
          const hasVal =
            node.props.value !== undefined || node.props.text !== undefined;
          const val = hasVal ? richLabel(node, values) : "";
          const badgeText = !val
            ? label
            : label && label !== val
              ? `${label}: ${val}`
              : val;
          return [badgeText, caption].filter(Boolean).join("\n\n");
        }

        if (node.kind === "svg") {
          const svgLines = [
            richNodeTitle(node),
            richString(node, "text"),
            richString(node, "alt"),
            ...richVector(node, DEFAULT_VECTOR_PALETTE).shapes.map(
              (shape) => shape.text ?? "",
            ),
          ]
            .filter(Boolean)
            .join("\n");
          return [svgLines, caption].filter(Boolean).join("\n\n");
        }

        if (node.kind === "check") {
          const current = values[richString(node, "bind", node.id)];
          const label = richString(node, "label", richString(node, "text"));
          return [`${current ? "☑" : "☐"}${label ? ` ${label}` : ""}`, caption]
            .filter(Boolean)
            .join("\n\n");
        }

        if (node.kind === "select") {
          const current = values[richString(node, "bind", node.id)];
          const label = richString(node, "label");
          const selected =
            current === undefined
              ? undefined
              : richOptions(node).find((option) => option.value === String(current));
          const display = selected
            ? selected.label
            : current !== undefined
              ? richDisplay(current)
              : "";
          const out = !display ? label : label ? `${label}: ${display}` : display;
          return [out, caption].filter(Boolean).join("\n\n");
        }

        if (node.kind === "range") {
          const current = values[richString(node, "bind", node.id)];
          const label = richString(node, "label");
          const normalized = richRange(node, current).value;
          const display = `${richString(node, "prefix")}${normalized}${richString(node, "suffix")}`;
          const out = label ? `${label}: ${display}` : display;
          return [out, caption].filter(Boolean).join("\n\n");
        }

        if (node.kind === "input") {
          const current = values[richString(node, "bind", node.id)];
          const label = richString(node, "label");
          const display =
            current === undefined
              ? ""
              : `${richString(node, "prefix")}${richDisplay(current)}${richString(node, "suffix")}`;
          const out = !display ? label : label ? `${label}: ${display}` : display;
          return [out, caption].filter(Boolean).join("\n\n");
        }

        const ownText = [
          richNodeTitle(node),
          richString(node, "text"),
          richString(node, "alt"),
        ]
          .filter(Boolean)
          .join("\n");
        return [
          ownText,
          caption,
          ...visibleRichChildren(node, values).map((child) => visit(child, values)),
        ]
          .filter(Boolean)
          .join("\n\n");
      };
      return doc.roots
        .map((id) => visit(id, rootValues))
        .filter(Boolean)
        .join("\n\n");
    })
    .filter(Boolean)
    .join("\n\n");
}
