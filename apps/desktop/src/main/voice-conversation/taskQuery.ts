const CJK_RUN_RE = /[\u3400-\u9fff\uf900-\ufaff]+/g;

function matchesCjkRun(haystack: string, run: string): boolean {
  if (haystack.includes(run)) return true;
  const chars = Array.from(run);
  if (chars.length < 3) return false;
  const chunks: string[] = [];
  for (let i = 0; i + 1 < chars.length; i += 2) {
    chunks.push(chars[i] + chars[i + 1]);
  }
  if (chars.length % 2 === 1) {
    chunks.push(chars[chars.length - 2] + chars[chars.length - 1]);
  }
  if (chunks.every((chunk) => haystack.includes(chunk))) return true;
  let cursor = 0;
  for (const ch of chars) {
    const idx = haystack.indexOf(ch, cursor);
    if (idx < 0) return false;
    cursor = idx + 1;
  }
  let bigramHits = 0;
  for (let i = 0; i + 1 < chars.length; i += 1) {
    if (haystack.includes(chars[i] + chars[i + 1])) bigramHits += 1;
  }
  return bigramHits >= Math.ceil((chars.length - 1) / 2);
}

export function matchesVoiceTaskQuery(haystack: string, rawQuery: string): boolean {
  const query = rawQuery.trim().toLowerCase();
  if (!query) return true;
  const normalizedHaystack = haystack.toLowerCase();
  if (normalizedHaystack.includes(query)) return true;
  const tokens = query
    .split(/[\s,，、;；:：/\\|()（）[\]【】\-_]+/)
    .filter(Boolean);
  if (!tokens.length) return true;
  return tokens.every((token) => {
    if (normalizedHaystack.includes(token)) return true;
    const cjkRuns = token.match(CJK_RUN_RE);
    if (!cjkRuns) return false;
    const asciiParts = token
      .replace(CJK_RUN_RE, ' ')
      .split(/\s+/)
      .filter(Boolean);
    return (
      asciiParts.every((part) => normalizedHaystack.includes(part)) &&
      cjkRuns.every((run) => matchesCjkRun(normalizedHaystack, run))
    );
  });
}
