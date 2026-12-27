import { z } from "zod";

export const ExtractSpecSchema = z.object({
  changeOnlyMs: z.number().int().min(500).max(15000).optional(),
  from: z.string().optional(),
  multiple: z.boolean().optional(),
  fields: z.record(
    z.string(),
    z.union([
      z.string(),
      z.object({
        selector: z.string().optional(),
        attr: z.string().optional(),
        type: z.enum(["text", "html", "attr", "href"]).optional(),
      }),
    ]),
  ),
  limit: z.number().int().positive().optional(),
});

export type ExtractFieldSpec =
  | string
  | {
      selector?: string;
      attr?: string;
      type?: "text" | "html" | "attr" | "href";
    };

export interface ExtractSpec {
  changeOnlyMs?: number;
  from?: string;
  multiple?: boolean;
  fields: Record<string, ExtractFieldSpec>;
  limit?: number;
}

interface NormalizedField {
  selector?: string;
  attr?: string;
  type: "text" | "html" | "attr" | "href";
}

export const EXTRACT_FIELD_HINT =
  "fields 的简写 string 是**纯 CSS 选择器**(取该元素 textContent);" +
  '要取属性用对象形式 {selector:"h3 a", attr:"title"};取链接用 {selector:"a", type:"href"}。' +
  '不要把属性名拼进选择器(如 "h3 a@title" 非法),也不要写自然语言。' +
  "不确定真实结构时,先用 snapshot(可带 selector 收窄)看 DOM,再据此写 extract 的选择器。";

export function collectSelectors(spec: ExtractSpec): string[] {
  const out: string[] = [];
  if (spec.from) out.push(spec.from);
  for (const f of Object.values(spec.fields)) {
    if (typeof f === "string") out.push(f);
    else if (f.selector) out.push(f.selector);
  }
  return out;
}

function normalizeFields(
  fields: Record<string, ExtractFieldSpec>,
): Record<string, NormalizedField> {
  const out: Record<string, NormalizedField> = {};
  for (const [name, f] of Object.entries(fields)) {
    if (typeof f === "string") {
      out[name] = { selector: f, type: "text" };
    } else {
      out[name] = {
        selector: f.selector,
        attr: f.attr,
        type: f.type ?? (f.attr ? "attr" : "text"),
      };
    }
  }
  return out;
}

function javascriptLiteral(value: unknown): string {
  return JSON.stringify(value).replace(
    /[<>\u2028\u2029]/g,
    (char) =>
      ({
        "<": "\\u003c",
        ">": "\\u003e",
        "\u2028": "\\u2028",
        "\u2029": "\\u2029",
      })[char]!,
  );
}

export function buildExtractFnSource(spec: ExtractSpec): string {
  if (spec.changeOnlyMs !== undefined) {
    return '() => ({ ok: false, error: "CHANGE_WAIT_UNSUPPORTED", count: 0, records: [] })';
  }
  const normalized = {
    from: spec.from,
    multiple: Boolean(spec.multiple),
    limit: spec.limit,
    fields: normalizeFields(spec.fields),
  };
  const specLiteral = javascriptLiteral(normalized);
  const hintLiteral = javascriptLiteral(EXTRACT_FIELD_HINT);
  return `() => {
  const SPEC = ${specLiteral};
  const HINT = ${hintLiteral};
  const bad = [];
  const qOne = (root, s) => { try { return root.querySelector(s); } catch (e) { bad.push(s); return null; } };
  const qAll = (root, s) => { try { return Array.from(root.querySelectorAll(s)); } catch (e) { bad.push(s); return []; } };
  const containers = SPEC.from
    ? (SPEC.multiple ? qAll(document, SPEC.from) : [qOne(document, SPEC.from)].filter(Boolean))
    : [document];
  const limited = SPEC.limit ? containers.slice(0, SPEC.limit) : containers;
  const pick = (container, f) => {
    const el = f.selector ? qOne(container, f.selector) : container;
    if (!el) return null;
    if (f.type === 'html') return el.innerHTML;
    if (f.type === 'href') {
      const h = el.getAttribute('href');
      try { return h == null ? null : new URL(h, location.href).href; } catch (_e) { return h; }
    }
    if (f.type === 'attr') return f.attr ? el.getAttribute(f.attr) : null;
    return (el.textContent || '').trim();
  };
  const records = limited.map((container) => {
    const rec = {};
    for (const name of Object.keys(SPEC.fields)) rec[name] = pick(container, SPEC.fields[name]);
    return rec;
  });
  if (bad.length) {
    return { ok: false, error: 'invalid CSS selector(s): ' + Array.from(new Set(bad)).join(', '), hint: HINT, count: records.length, records };
  }
  return { ok: true, count: records.length, records };
}`;
}

export const PageTextSpecSchema = z.object({
  selector: z.string().optional(),
  offset: z.number().int().nonnegative().optional(),
  maxChars: z.number().int().nonnegative().max(100_000).optional(),
});
export type PageTextSpec = z.infer<typeof PageTextSpecSchema>;

export interface PageText {
  ok: boolean;
  error?: string;
  url: string;
  title: string;
  readyState: string;
  found: boolean;
  length: number;
  capped?: boolean;
  text: string;
}

export function buildPageTextFnSource(spec: PageTextSpec): string {
  const specLiteral = javascriptLiteral({
    selector: spec.selector ?? null,
    offset: spec.offset ?? 0,
    maxChars: spec.maxChars ?? 8000,
  });
  return `() => {
  const SPEC = ${specLiteral};
  const state = { url: location.href, title: document.title, readyState: document.readyState };
  let root = document.body;
  if (SPEC.selector) {
    try { root = document.querySelector(SPEC.selector); }
    catch (e) { return { ok: false, error: 'invalid CSS selector: ' + SPEC.selector, ...state, found: false, length: 0, text: '' }; }
  }
  const raw = root ? (typeof root.innerText === 'string' ? root.innerText : (root.textContent || '')) : '';
  const text = raw.replace(/[ \\t\\u00a0]+\\n/g, '\\n').replace(/\\n{3,}/g, '\\n\\n').trim();
  return { ok: true, ...state, found: !!root, length: text.length, text: text.slice(SPEC.offset, SPEC.offset + SPEC.maxChars) };
}`;
}

export const BrowserDomReadSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("extract"), extract: ExtractSpecSchema }).strict(),
  z.object({ kind: z.literal("login-wall") }).strict(),
  z.object({ kind: z.literal("text"), text: PageTextSpecSchema }).strict(),
]);
export type BrowserDomRead = z.infer<typeof BrowserDomReadSchema>;

export const LOGIN_WALL_FN = `() => {
  const docs = [document];
  for (const frame of document.querySelectorAll('iframe')) {
    try { if (frame.contentDocument) docs.push(frame.contentDocument); } catch {}
  }
  const has = (selector) => docs.some((doc) => doc.querySelector(selector));
  return {
    password: !!has('input[type=password]'),
    code: !!has('input[autocomplete="one-time-code"]'),
  };
}`;

export function buildDomReadSource(input: unknown): string {
  const read = BrowserDomReadSchema.parse(input);
  if (read.kind === "extract") return buildExtractFnSource(read.extract);
  return read.kind === "text" ? buildPageTextFnSource(read.text) : LOGIN_WALL_FN;
}
