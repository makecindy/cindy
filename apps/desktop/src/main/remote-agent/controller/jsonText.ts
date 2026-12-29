interface JsonNode {
  start: number;
  end: number;
  entries?: Array<{ key: string | number; node: JsonNode }>;
}

interface Edit {
  start: number;
  end: number;
  text: string;
}

function readNode(text: string): JsonNode {
  let at = 0;
  const skipSpace = () => { while (at < text.length && ' \t\n\r'.includes(text[at])) at += 1; };
  const skipString = () => {
    for (at += 1; text[at] !== '"'; at += 1) if (text[at] === '\\') at += 1;
    at += 1;
  };
  const read = (): JsonNode => {
    skipSpace();
    const start = at;
    const open = text[at];
    if (open === '"') {
      skipString();
      return { start, end: at };
    }
    if (open !== '{' && open !== '[') {
      while (at < text.length && !' \t\n\r,]}'.includes(text[at])) at += 1;
      return { start, end: at };
    }
    const entries: NonNullable<JsonNode['entries']> = [];
    at += 1;
    for (skipSpace(); text[at] !== '}' && text[at] !== ']'; skipSpace()) {
      if (text[at] === ',') {
        at += 1;
        continue;
      }
      let key: string | number = entries.length;
      if (open === '{') {
        const keyStart = at;
        skipString();
        key = JSON.parse(text.slice(keyStart, at)) as string;
        skipSpace();
        at += 1;
      }
      entries.push({ key, node: read() });
    }
    at += 1;
    return { start, end: at, entries };
  };
  return read();
}

function applyEdits(text: string, edits: readonly Edit[]): string {
  let at = 0;
  const parts: string[] = [];
  for (const edit of edits) {
    parts.push(text.slice(at, edit.start), edit.text);
    at = edit.end;
  }
  return parts.join('') + text.slice(at);
}

function collectEdits({ start, end, entries }: JsonNode, before: unknown, after: unknown, edits: Edit[]): boolean {
  if (!entries) {
    if (Object.is(before, after)) return true;
    if (typeof before !== 'string' || typeof after !== 'string') return false;
    edits.push({ start, end, text: JSON.stringify(after) });
    return true;
  }
  if (!after || typeof after !== 'object' || Array.isArray(after) !== Array.isArray(before)) return false;
  const keys = new Set(entries.map(({ key }) => String(key)));
  if (keys.size !== entries.length) return false;
  const added = Object.entries(after).filter(([key]) => !keys.has(key));
  if (added.length) {
    if (Array.isArray(after)) return false;
    const members = added.map(([key, value]) => `${JSON.stringify(key)}:${JSON.stringify(value)}`).join(',');
    edits.push({ start: start + 1, end: start + 1, text: entries.length ? `${members},` : members });
  }
  return entries.every(({ key, node }) => Object.hasOwn(after, key)
    && collectEdits(node, (before as Record<string, unknown>)[key], (after as Record<string, unknown>)[key], edits));
}

export function rewriteJson(text: string, after: unknown): string | null {
  const before: unknown = JSON.parse(text);
  const edits: Edit[] = [];
  return collectEdits(readNode(text), before, after, edits) ? applyEdits(text, edits) : null;
}

export function mapJsonStrings(text: string, map: (value: string, key: string) => string): string {
  JSON.parse(text);
  const edits: Edit[] = [];
  const visit = ({ start, end, entries }: JsonNode, key: string): void => {
    if (entries) {
      for (const entry of entries) visit(entry.node, typeof entry.key === 'number' ? key : entry.key);
    } else if (text[start] === '"') {
      const value = JSON.parse(text.slice(start, end)) as string;
      const mapped = map(value, key);
      if (mapped !== value) edits.push({ start, end, text: JSON.stringify(mapped) });
    }
  };
  visit(readNode(text), '');
  return applyEdits(text, edits);
}
