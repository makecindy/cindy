import { collectXdtImageRefs } from '../xdtRefs.js';

interface Segment {
  kind: 'code' | 'text';
  content: string;
}

export function markdownToTelegramHtml(md: string): { html: string; imageUrls: string[] } {
  const imageUrls: string[] = [];
  const html = splitByCodeFence(md)
    .map((segment) =>
      segment.kind === 'code'
        ? renderFence(segment.content)
        : renderTextSegment(segment.content, imageUrls),
    )
    .join('');
  return { html, imageUrls };
}

export function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

const TELEGRAM_ENTITY_TEXT: Record<string, string> = {
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&amp;': '&',
};

export function decodeTelegramHtmlEntities(text: string): string {
  return text.replace(/&(?:lt|gt|quot|amp);/g, (entity) => TELEGRAM_ENTITY_TEXT[entity]);
}

export function stripTelegramHtmlTags(html: string): string {
  let out = '';
  let inTag = false;
  for (const ch of html) {
    if (!inTag && ch === '<') {
      inTag = true;
    } else if (inTag && ch === '>') {
      inTag = false;
    } else if (!inTag) {
      out += ch;
    }
  }
  return decodeTelegramHtmlEntities(out);
}

function splitByCodeFence(text: string): Segment[] {
  const segments: Segment[] = [];
  const re = /```[\s\S]*?(?:```|$)/g;
  let last = 0;
  for (const match of text.matchAll(re)) {
    const index = match.index ?? 0;
    if (index > last) segments.push({ kind: 'text', content: text.slice(last, index) });
    segments.push({ kind: 'code', content: match[0] });
    last = index + match[0].length;
  }
  if (last < text.length) segments.push({ kind: 'text', content: text.slice(last) });
  return segments;
}

function renderFence(fence: string): string {
  const m = fence.match(/^```([^`\n]*)\n?([\s\S]*?)(?:```)?$/);
  const lang = (m?.[1] ?? '').trim();
  const body = m?.[2] ?? '';
  const langAttr = /^[\w+#.-]{1,32}$/.test(lang) ? ` class="language-${lang}"` : '';
  return `<pre><code${langAttr}>${escapeHtml(body.replace(/\n$/, ''))}</code></pre>`;
}

function renderTextSegment(segment: string, imageUrls: string[]): string {
  const lines = segment.split('\n');
  const rendered: string[] = [];
  for (const line of lines) {
    const { text: withoutImages, found } = extractImageTokens(line, (url) => imageUrls.push(url));
    if (found) {
      const cleaned = withoutImages.replace(/[ \t]{2,}/g, ' ').trim();
      if (cleaned.length === 0) continue;
      rendered.push(renderInline(cleaned));
      continue;
    }
    rendered.push(renderLine(line));
  }
  return rendered.join('\n');
}

function renderLine(line: string): string {
  const heading = line.match(/^(#{1,6})[ \t]{1,8}(.*)$/);
  if (heading) return `<b>${renderInline(heading[2])}</b>`;
  const quote = line.match(/^>\s?(.*)$/);
  if (quote) return `<blockquote>${renderInline(quote[1])}</blockquote>`;
  if (/^[ \t]{0,64}(?:[-*_][ \t]{0,64}){3,64}$/.test(line) && line.trim().length >= 3) {
    return '———';
  }
  return renderInline(line);
}

function renderInline(text: string): string {
  return text
    .split(/(`[^`]*`)/)
    .map((part) => {
      if (part.startsWith('`') && part.endsWith('`') && part.length >= 2) {
        return `<code>${escapeHtml(part.slice(1, -1))}</code>`;
      }
      let out = escapeHtml(part);
      out = out.replace(
        /(!?)\[([^\]]{0,512})\]\((?:&lt;(https?:\/\/(?:(?!&[lg]t;)\S){1,2048})&gt;|(https?:\/\/[^)\s]{1,2048}))\)/gi,
        (match, image: string, label: string, angled?: string, bare?: string) => {
          const url = angled ?? bare;
          if (!url || (!image && !label)) return match;
          return `<a href="${url.replace(/"/g, '&quot;')}">${label || url}</a>`;
        },
      );
      out = out.replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>');
      out = out.replace(/__([^_]+)__/g, '<b>$1</b>');
      out = out.replace(/(^|[^*\w])\*([^*\n]+)\*(?=[^*\w]|$)/g, '$1<i>$2</i>');
      out = out.replace(/~~([^~]+)~~/g, '<s>$1</s>');
      return out;
    })
    .join('');
}

function extractImageTokens(
  line: string,
  onUrl: (url: string) => void,
): { text: string; found: boolean } {
  const images = collectXdtImageRefs(line);
  if (images.length === 0) return { text: line, found: false };
  let text = '';
  let cursor = 0;
  for (const { start, end, url } of images) {
    text += line.slice(cursor, start);
    cursor = end;
    onUrl(url);
  }
  return { text: text + line.slice(cursor), found: true };
}
