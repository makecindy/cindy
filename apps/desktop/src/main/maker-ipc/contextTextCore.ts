export function sliceWholeCodePoints(text: string, start: number, end = text.length): string {
  const splitsPair = (at: number) => (text.codePointAt(at - 1) ?? 0) > 0xffff;
  return text.slice(splitsPair(start) ? start + 1 : start, splitsPair(end) ? end - 1 : end);
}

export function contextPrefix(text: string, limit: number): string {
  return sliceWholeCodePoints(text, 0, limit).toWellFormed();
}
