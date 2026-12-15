function splitsPair(text: string, offset: number): boolean {
  return (text.codePointAt(offset - 1) ?? 0) > 0xffff;
}

function prefix(text: string, end: number): string {
  return text.slice(0, splitsPair(text, end) ? end - 1 : end);
}

export function truncate(text: string, cap: number): string {
  if (text.length <= cap) return text;
  return `${prefix(text, cap)}…(truncated)`;
}

export function excerpt(text: string, cap: number, marker = '\n…(middle omitted)…\n'): string {
  if (text.length <= cap) return text;
  if (cap <= marker.length) return prefix(text, cap);
  const head = Math.ceil((cap - marker.length) / 2);
  const tail = cap - marker.length - head;
  const start = text.length - tail;
  return prefix(text, head) + marker + text.slice(splitsPair(text, start) ? start + 1 : start);
}
