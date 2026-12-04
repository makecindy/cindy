const CJK_RUN_RE = /[\u3400-\u9fff\uf900-\ufaff]+/g;

function matchesCjkRun(haystack: string, run: string): boolean {
  if (haystack.includes(run)) return true;
  const chars = Array.from(run);
  if (chars.length < 3) return false;
  // Non-overlapping 2-char chunks match natural Chinese compounds where extra
  // words sit in between (e.g. "账单告警" -> ["账单", "告警"] matching "生产环境账单服务告警排查").
  const chunks: string[] = [];
  for (let i = 0; i + 1 < chars.length; i += 2) {
    chunks.push(chars[i] + chars[i + 1]);
  }
  if (chars.length % 2 === 1) {
    chunks.push(chars[chars.length - 2] + chars[chars.length - 1]);
  }
  if (chunks.every((chunk) => haystack.includes(chunk))) return true;
  // Ordered character subsequence with >= 50% adjacent-bigram coverage handles
  // odd-length abbreviations like "移动端卡片" against "移动端语音通话卡片适配".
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

/**
 * Natural-language task search matcher supporting multi-token queries and
 * non-contiguous CJK compound phrases spoken during live voice calls.
 */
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
