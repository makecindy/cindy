export type LegalSegment = { kind: 'text' | 'terms' | 'privacy'; text: string };

export function parseLegalSegments(input: string): LegalSegment[] {
  const out: LegalSegment[] = [];
  const re = /<(terms|privacy)>(.*?)<\/\1>/g;
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(input))) {
    if (match.index > last) out.push({ kind: 'text', text: input.slice(last, match.index) });
    out.push({ kind: match[1] as 'terms' | 'privacy', text: match[2] });
    last = match.index + match[0].length;
  }
  if (last < input.length) out.push({ kind: 'text', text: input.slice(last) });
  return out;
}
