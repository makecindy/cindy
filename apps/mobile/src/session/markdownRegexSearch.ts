export function createMarkdownRegexSearch<T = never>(input: string) {
  const pending = new Map<string, { from: number; match: RegExpExecArray | null }>();
  const searched = new Set<string>();
  const candidates = new Map<string, { from: number; through: number; value: T }>();
  let candidateThrough = Infinity;
  return {
    next: (key: string, from: number, build: () => T): T => {
      const cached = candidates.get(key);
      if (cached && from >= cached.from && from <= cached.through) return cached.value;
      candidateThrough = Infinity;
      const value = build();
      candidates.set(key, { from, through: candidateThrough, value });
      return value;
    },
    begin: () => searched.clear(),
    exec: (regex: RegExp): RegExpExecArray | null => {
      const from = regex.lastIndex;
      const key = `${regex.source}/${regex.flags}`;
      if (searched.has(key)) {
        const match = regex.exec(input);
        if (match) candidateThrough = Math.min(candidateThrough, match.index);
        return match;
      }
      searched.add(key);
      let cached = pending.get(key);
      if (!cached || from < cached.from || (cached.match !== null && from > cached.match.index)) {
        cached = { from, match: regex.exec(input) };
        pending.set(key, cached);
      } else {
        regex.lastIndex = cached.match ? cached.match.index + cached.match[0].length : 0;
      }
      if (cached.match) candidateThrough = Math.min(candidateThrough, cached.match.index);
      return cached.match;
    },
  };
}
