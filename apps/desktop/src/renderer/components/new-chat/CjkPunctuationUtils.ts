const CJK_CONTEXT = /[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/;

export function visitCjkContextPunctuation(
  text: string,
  visit?: (index: number) => void,
  from = 0,
  to = text.length,
): boolean {
  if (from >= to || !CJK_CONTEXT.test(text)) return false;
  const runs = /[\s!"'(),.:;?[\]{}]+|[\u3000-\u303f\uff00-\uffef]/g;
  let found = false;
  let match: RegExpExecArray | null;
  while ((match = runs.exec(text)) !== null) {
    const start = match.index;
    const end = runs.lastIndex;
    if (start >= to) break;
    if (end <= from) continue;
    const adjacentToCjk =
      (start > 0 && CJK_CONTEXT.test(text[start - 1])) ||
      (end < text.length && CJK_CONTEXT.test(text[end]));
    for (let i = Math.max(start, from); i < end && i < to; i += 1) {
      if (!CJK_CONTEXT.test(text[i]) && !(adjacentToCjk && !/\s/.test(text[i]))) continue;
      if (!visit) return true;
      visit(i);
      found = true;
    }
  }
  return found;
}

export function hasCjkContextPunctuation(
  text: string,
  from = 0,
  to = text.length,
): boolean {
  return visitCjkContextPunctuation(text, undefined, from, to);
}
