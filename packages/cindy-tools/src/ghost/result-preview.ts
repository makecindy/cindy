const pageBytes = 12 * 1024;
export type Json = null | string | number | boolean | Json[] | { [key: string]: Json };
export type ResultQuery = { id: string; path?: string; offset?: number; q?: string };
const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
function pointer(path: string, key: string) {
  const result = path + '/' + key.replaceAll('~', '~0').replaceAll('/', '~1');
  if (result.length > 1024) throw new RangeError('Result path exceeds the read budget');
  return result;
}
const excluded = /^(?:saved_?to|out_?file|saved_?path|file_?path|attachments?|images?|media|cards?|views?|_meta|structuredContent|_?xdt_.+)$/i;
export function eligible(value: Json, depth = 0): boolean {
  if (depth > 48) return false;
  if (typeof value === 'string') {
    if (/(?:cindy-media|xdt-image):\/\//i.test(value)) return false;
    if (/^\s*[[{]/.test(value)) {
      try { return eligible(JSON.parse(value), depth + 1); } catch { return false; }
    }
    return true;
  }
  if (!value || typeof value !== 'object') return true;
  if (Array.isArray(value)) return value.every(item => eligible(item, depth + 1));
  if (typeof value.type === 'string' && /^(image|audio|video|file|resource|resource_link|card|view|attachment)$/i.test(value.type)) return false;
  return Object.entries(value).every(([key, item]) => !excluded.test(key) &&
    !(['error', 'errors', 'errorCode', 'error_code'].includes(key) && !!item) &&
    !(['ok', 'success'].includes(key) && item === false) && !(key === 'isError' && item === true) &&
    !(key === 'status' && ['error', 'failed', 'failure'].includes(String(item))) && eligible(item, depth + 1));
}
function boundary(text: string, index: number) {
  return index > 0 && /[\uDC00-\uDFFF]/.test(text.charAt(index)) && /[\uD800-\uDBFF]/.test(text.charAt(index - 1)) ? index - 1 : index;
}
function excerpt(text: string, budget: number, tail = false) {
  let part = tail ? text.slice(boundary(text, Math.max(0, text.length - budget))) : text.slice(0, boundary(text, budget));
  while (Buffer.byteLength(part) > budget) part = tail ? part.slice(part.codePointAt(0)! > 65535 ? 2 : 1) : part.slice(0, boundary(part, part.length - 1));
  return part;
}
function reference(id: string, path: string, value: Json) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return { $ref: { id, path, chars: text.length, bytes: Buffer.byteLength(text), head: excerpt(text, 48) } };
}
function fold(id: string, path: string, value: Json, counts: Record<string, number>, inRow = false): unknown {
  if (typeof value === 'string') return Buffer.byteLength(value) > 256 ? reference(id, path, value) : value;
  if (!value || typeof value !== 'object') return value;
  if (inRow && size(value) > 1024) return reference(id, path, value);
  if (Array.isArray(value)) {
    counts[path] = value.length;
    return value.map((row, index) => foldRow(id, pointer(path, String(index)), row, counts));
  }
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, fold(id, pointer(path, key), item, counts, inRow)]));
}
function foldRow(id: string, path: string, row: Json, counts: Record<string, number>): unknown {
  return row && typeof row === 'object' && !Array.isArray(row)
    ? Object.fromEntries(Object.entries(row).map(([key, item]) => [key, fold(id, pointer(path, key), item, counts, true)]))
    : fold(id, path, row, counts, true);
}
function largestArray(root: Json) {
  let best: { rows: Json[]; path: string } | undefined;
  function visit(value: Json, path: string) {
    if (Array.isArray(value)) {
      if (!best || value.length > best.rows.length) best = { rows: value, path };
    } else if (value && typeof value === 'object') {
      for (const [key, item] of Object.entries(value)) visit(item, pointer(path, key));
    }
  }
  visit(root, '');
  return best;
}
function* searchableFields(value: Json, path: string): Generator<{ value: Json; path: string }> {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    for (const [key, child] of Object.entries(value)) yield* searchableFields(child, pointer(path, key));
  } else {
    yield { value, path };
  }
}

function rowPage(rows: Json[], id: string, path: string, start: number) {
  const items: unknown[] = [];
  let used = size({ id, path, offset: start, items, nextOffset: rows.length }) + 4;
  for (let index = start; index < rows.length && items.length < 60; index++) {
    let item: unknown = rows[index];
    let bytes = size(item) + 1;
    if (used + bytes > pageBytes && !items.length) {
      item = reference(id, pointer(path, String(index)), rows[index]);
      bytes = size(item) + 1;
    }
    if (used + bytes > pageBytes) break;
    items.push(item);
    used += bytes;
  }
  const end = start + items.length;
  return { id, path, offset: start, items, nextOffset: end < rows.length ? end : null };
}
export function preview(id: string, root: Json) {
  if (typeof root === 'string') {
    const headings: { title: string; offset: number }[] = [];
    let fence = '';
    for (const line of root.matchAll(/^.*$/gm)) {
      const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line[0])?.[1];
      if (marker) {
        if (!fence) fence = marker;
        else if (marker.startsWith(fence) && line[0].trim() === marker) fence = '';
        continue;
      }
      const heading = !fence && /^ {0,3}#{1,6}[ \t]+(.+)/.exec(line[0]);
      if (heading) headings.push({ title: excerpt(heading[1], 100), offset: line.index! });
    }
    const toc = headings.slice(0, 40).map((entry, index) => ({ ...entry, chars: (headings[index + 1]?.offset ?? root.length) - entry.offset }));
    return { mode: 'text', id, chars: root.length, head: excerpt(root, 1250), tail: excerpt(root, 760, true), toc, headingCount: headings.length, nextRead: { id, offset: 0 } };
  }
  const counts = Object.create(null) as Record<string, number>;
  const folded = { mode: 'folded', id, counts, value: fold(id, '', root, counts) };
  if (size(folded) <= pageBytes) return folded;
  const target = largestArray(root);
  if (!target?.rows.length || target.path.length > 512) return undefined;
  const { rows, path } = target;
  const fields = new Map<string, Set<string>>();
  for (const row of rows) {
    if (row && typeof row === 'object' && !Array.isArray(row)) for (const [key, value] of Object.entries(row)) {
      if (!fields.has(key)) fields.set(key, new Set());
      fields.get(key)!.add(value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value);
    }
  }
  let pageCount = 1, next = rowPage(rows, id, path, 0).nextOffset;
  while (next !== null) { next = rowPage(rows, id, path, next).nextOffset; pageCount++; }
  const samples = [...new Set([0, rows.length - 1])].map(index => ({ index, row: foldRow(id, pointer(path, String(index)), rows[index], {}) }));
  const siblings: { path: string; type: string; count?: number }[] = [];
  const result = { mode: 'paged', siblings, id, path, count: rows.length, pageCount, fields: Object.fromEntries([...fields].map(([key, types]) => [key, [...types]])), samples, nextRead: { id, path, offset: 0 } };
  let remaining = pageBytes - size(result);
  for (const field of searchableFields(root, '')) {
    if (field.path === path || field.value === null || field.value === '' ||
        (Array.isArray(field.value) && !field.value.length)) continue;
    const summary = Array.isArray(field.value)
      ? { path: field.path, type: 'array', count: field.value.length }
      : { path: field.path, type: typeof field.value };
    const bytes = size(summary) + 1;
    if (bytes > remaining) break;
    siblings.push(summary);
    remaining -= bytes;
  }
  return result;
}
export function page(root: Json, query: ResultQuery) {
  const { id, q } = query;
  let { path = '', offset = 0 } = query;
  if (!Number.isSafeInteger(offset) || offset < 0 || path.length > 1024 || (q !== undefined && (!q || q.length > 256))) return undefined;
  const noMatch = () => ({ ok: true, id, path, offset: null, matched: false, items: [], nextOffset: null });
  let value = root;
  if (path) {
    if (!path.startsWith('/') || /~(?![01])/.test(path)) return undefined;
    for (const token of path.slice(1).split('/')) {
      const key = token.replaceAll('~1', '/').replaceAll('~0', '~');
      if (!value || typeof value !== 'object' || !Object.hasOwn(value, key) || (Array.isArray(value) && !/^(?:0|[1-9]\d*)$/.test(key))) return undefined;
      value = (value as Record<string, Json>)[key];
    }
  }
  if (q) {
    const fields = query.path === undefined ? searchableFields(root, '') : [{ path, value }];
    let found = false;
    for (const field of fields) {
      const index = Array.isArray(field.value)
        ? field.value.findIndex((item, index) => index >= offset && JSON.stringify(item).includes(q))
        : (typeof field.value === 'string' ? field.value : JSON.stringify(field.value)).indexOf(q, offset);
      if (index < 0) continue;
      path = field.path;
      value = field.value;
      offset = index;
      found = true;
      break;
    }
    if (!found) return noMatch();
  }
  if (Array.isArray(value)) {
    if (offset > value.length) return undefined;
    return rowPage(value, id, path, offset);
  }
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  if (offset > text.length) return undefined;
  offset = boundary(text, offset);
  let low = 0, high = Math.min(pageBytes, text.length - offset);
  const result = (length: number) => {
    const end = boundary(text, offset + length);
    return { id, path, offset, text: text.slice(offset, end), nextOffset: end < text.length ? end : null };
  };
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (size(result(mid)) <= pageBytes) low = mid; else high = mid - 1;
  }
  return result(low);
}
