export function sliceDetachedString(text: string, maxLength: number): string {
  if (maxLength >= text.length) return text;
  return JSON.parse(JSON.stringify(text.slice(0, maxLength))) as string;
}
