export function sliceByCodePoints(text: string, maxCodePoints: number): string {
  if (maxCodePoints <= 0) return '';
  if (text.length <= maxCodePoints) return text;
  let count = 0;
  let index = 0;
  while (index < text.length && count < maxCodePoints) {
    const codePoint = text.codePointAt(index)!;
    index += codePoint > 0xffff ? 2 : 1;
    count += 1;
  }
  return index >= text.length ? text : text.slice(0, index);
}

export function countCodePoints(text: string): number {
  let count = 0;
  for (let index = 0; index < text.length; ) {
    const codePoint = text.codePointAt(index)!;
    index += codePoint > 0xffff ? 2 : 1;
    count += 1;
  }
  return count;
}
