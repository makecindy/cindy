export const BOT_GROUP_ATTACHMENT_LINK_PROTOCOL = 'cindy-attachment:';

const ATTACHMENT_LINK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const ATTACHMENT_LINK_HREF_RE = /^cindy-attachment:\/\/([A-Za-z0-9][A-Za-z0-9._:-]{0,127})$/i;
const ATTACHMENT_LINK_TARGET_RE = /^\(\s*<?(cindy-attachment:\/\/[A-Za-z0-9][A-Za-z0-9._:-]{0,127})>?\s*\)/i;
const DANGLING_ATTACHMENT_LINK_TAIL_RE = /\[([^\]\r\n]+)\]\(\s*<?cindy-attachment:\/\/[A-Za-z0-9._:-]*>?(…)?$/i;

export function isValidBotGroupAttachmentLinkId(attachmentId: string): boolean {
  return ATTACHMENT_LINK_ID_RE.test(attachmentId) && !attachmentId.includes('..');
}

export function buildBotGroupAttachmentLinkHref(attachmentId: string): string | null {
  if (!isValidBotGroupAttachmentLinkId(attachmentId)) return null;
  return `${BOT_GROUP_ATTACHMENT_LINK_PROTOCOL}//${attachmentId}`;
}

export function parseBotGroupAttachmentLinkHref(href: string | undefined | null): string | null {
  if (!href) return null;
  const match = ATTACHMENT_LINK_HREF_RE.exec(href.trim());
  if (!match) return null;
  const id = match[1]!;
  return id.includes('..') ? null : id;
}

function findClosingBracket(text: string, openBracket: number): number {
  let depth = 1;
  let index = openBracket + 1;
  while (index < text.length) {
    const ch = text[index]!;
    if (ch === '\\' && index + 1 < text.length) {
      index += 2;
      continue;
    }
    if (ch === '`') {
      let ticks = 1;
      while (text[index + ticks] === '`') ticks += 1;
      const closeTicks = text.indexOf('`'.repeat(ticks), index + ticks);
      if (closeTicks < 0) return -1;
      index = closeTicks + ticks;
      continue;
    }
    if (ch === '[') depth += 1;
    else if (ch === ']') {
      depth -= 1;
      if (depth === 0) return index;
    }
    index += 1;
  }
  return -1;
}

export function stripBotGroupAttachmentLinks(text: string): string {
  if (!text.toLowerCase().includes('cindy-attachment://')) return text;
  let out = '';
  let index = 0;
  let fenceChar: '`' | '~' | null = null;
  let fenceLen = 0;
  let lineStart = true;

  while (index < text.length) {
    if (lineStart) {
      let probe = index;
      let indent = 0;
      while (probe < text.length && text[probe] === ' ' && indent < 3) {
        probe += 1;
        indent += 1;
      }
      const ch = text[probe];
      if (ch === '`' || ch === '~') {
        let count = 0;
        while (text[probe + count] === ch) count += 1;
        if (count >= 3) {
          const lineEnd = text.indexOf('\n', probe + count);
          const end = lineEnd < 0 ? text.length : lineEnd + 1;
          const rest = text.slice(probe + count, lineEnd < 0 ? text.length : lineEnd);
          if (!fenceChar && (ch === '~' || !rest.includes('`'))) {
            fenceChar = ch;
            fenceLen = count;
            out += text.slice(index, end);
            index = end;
            lineStart = true;
            continue;
          }
          if (fenceChar === ch && count >= fenceLen && rest.trim() === '') {
            fenceChar = null;
            fenceLen = 0;
            out += text.slice(index, end);
            index = end;
            lineStart = true;
            continue;
          }
        }
      }
      if (fenceChar) {
        const lineEnd = text.indexOf('\n', index);
        const end = lineEnd < 0 ? text.length : lineEnd + 1;
        out += text.slice(index, end);
        index = end;
        lineStart = true;
        continue;
      }
    }

    const ch = text[index]!;
    if (ch === '\n') {
      out += ch;
      index += 1;
      lineStart = true;
      continue;
    }
    lineStart = false;

    if (ch === '\\' && index + 1 < text.length) {
      out += text.slice(index, index + 2);
      index += 2;
      continue;
    }
    if (ch === '`') {
      let ticks = 1;
      while (text[index + ticks] === '`') ticks += 1;
      const closeTicks = text.indexOf('`'.repeat(ticks), index + ticks);
      if (closeTicks >= 0) {
        out += text.slice(index, closeTicks + ticks);
        index = closeTicks + ticks;
        continue;
      }
    }
    if (ch === '!' && text[index + 1] === '[') {
      out += '![';
      index += 2;
      continue;
    }
    if (ch === '[') {
      const closeBracket = findClosingBracket(text, index);
      if (closeBracket > index + 1) {
        const targetMatch = ATTACHMENT_LINK_TARGET_RE.exec(text.slice(closeBracket + 1));
        if (targetMatch && parseBotGroupAttachmentLinkHref(targetMatch[1])) {
          out += text.slice(index + 1, closeBracket);
          index = closeBracket + 1 + targetMatch[0].length;
          continue;
        }
      }
    }
    out += ch;
    index += 1;
  }
  return out;
}

export function stripDanglingBotGroupAttachmentLinkTail(text: string): string {
  return text.replace(DANGLING_ATTACHMENT_LINK_TAIL_RE, '$1$2');
}
