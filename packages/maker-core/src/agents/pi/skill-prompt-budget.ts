/* @preserve limit constrains decoded, whitespace-normalized semantic Unicode code points, including the final …, and does not promise XML line length or a model tokenizer token limit. */
export function limitSkillPromptDescriptions(systemPrompt: string, limit = 160): string | undefined {
  const entities: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
  const decode = (value: string): string => value.replace(/&(#(?:x[0-9a-f]+|[0-9]+)|amp|lt|gt|quot|apos);/gi, (match, entity: string) => {
    if (entity[0] === '#') {
      const hexadecimal = entity[1]?.toLowerCase() === 'x';
      const codePoint = Number.parseInt(entity.slice(hexadecimal ? 2 : 1), hexadecimal ? 16 : 10);
      if (Number.isSafeInteger(codePoint) && codePoint >= 0 && codePoint <= 0x10ffff && !(codePoint >= 0xd800 && codePoint <= 0xdfff)) return String.fromCodePoint(codePoint);
      return match;
    }
    return entities[entity.toLowerCase()] ?? match;
  });
  const encode = (value: string): string => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
  const truncate = (value: string): string => {
    const normalized = decode(value).replace(/\s+/gu, ' ').trim();
    const codePoints = Array.from(normalized);
    if (codePoints.length <= limit) return value;
    const contentLimit = Math.max(0, limit - 1);
    const minimumBoundary = Math.ceil(limit * 0.6);
    const naturalBoundary = /[。；！？.!?;,\s]/u;
    let end = contentLimit;
    for (let index = contentLimit; index >= minimumBoundary; index -= 1) {
      if (naturalBoundary.test(codePoints[index - 1] ?? '')) {
        end = index;
        break;
      }
    }
    let prefix = codePoints.slice(0, end).join('').replace(/\s+$/u, '');
    if (!prefix) prefix = codePoints.slice(0, contentLimit).join('');
    return encode(prefix + '…');
  };
  if (typeof systemPrompt !== 'string' || !systemPrompt.includes('<available_skills')) return undefined;
  let changed = false;
  const limited = systemPrompt.replace(/<available_skills\b[^>]*>(?:(?!<available_skills\b)[\s\S])*?<\/available_skills>/gu, (block) => {
    const next = block.replace(/<skill\b[^>]*>[\s\S]*?<\/skill>/gu, (skill) => skill.replace(/(<description\b[^>]*>)([\s\S]*?)(<\/description>)/gu, (match, open: string, value: string, close: string) => {
      const replacement = truncate(value);
      if (replacement === value) return match;
      changed = true;
      return open + replacement + close;
    }));
    return next;
  });
  return changed ? limited : undefined;
}
