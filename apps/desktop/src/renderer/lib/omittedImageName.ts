export function omittedImageName(message: string): string | null {
  const match = /^Image ("(?:[^"\\]|\\.)*") was omitted because its data is invalid\. Send a replacement image if needed\. Your text was retained\.$/.exec(message);
  if (!match) return null;
  try {
    return JSON.parse(match[1]) as string;
  } catch {
    return null;
  }
}
