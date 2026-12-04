export { RICH_COLOR_ROLES, richColor, richVisualStyle, richVector, type RichColorRole, type RichPalette } from "./richAnswerVisual";
export { youtubeVideo } from "./youtubeVideo";
/** Model-neutral, declarative answer components. No code evaluation or I/O. */
export const RICH_ANSWER_LANGUAGE = "cindy-ui";
export const RICH_ANSWER_KINDS = [
  "text",
  "markdown",
  "heading",
  "icon",
  "stack",
  "row",
  "grid",
  "group",
  "divider",
  "image",
  "video",
  "audio",
  "code",
  "math",
  "diagram",
  "stat",
  "chart",
  "svg",
  "range",
  "input",
  "check",
  "select",
  "button",
  "form",
  "details",
  "tabs",
  "table",
  "steps",
  "badge",
  "repeat",
  "annotate",
] as const;
export type RichAnswerKind = (typeof RICH_ANSWER_KINDS)[number];
export type RichValue = string | number | boolean;
/** Bounded JSON: table rows and plugin results. Scalars keep the original value semantics. */
export type RichData = RichValue | readonly RichData[] | { readonly [key: string]: RichData };
export type RichValues = Readonly<Record<string, RichData | undefined>>;
export interface RichNode {
  id: string;
  kind: RichAnswerKind;
  props: Record<string, unknown>;
  children: string[];
}
export interface RichDocument {
  nodes: ReadonlyMap<string, RichNode>;
  roots: readonly string[];
  revision: number;
  issues: number;
}
export type RichPart = {
  kind: "markdown" | "rich";
  key: number;
  source: string;
  complete: boolean;
};
const ID = /^[a-zA-Z0-9_-]{1,80}$/;
const MAX_SOURCE = 2_000_000;
const MAX_NODES = 2048;
const MAX_DEPTH = 32;
/** Kinds whose children are separate `create` operations. */
const CONTAINER_KINDS = [
  "stack",
  "row",
  "grid",
  "group",
  "form",
  "details",
  "tabs",
  "repeat",
];

/** Kinds that render `props.text`; only these can carry a bare string. */
const TEXT_PROP_KINDS: RichAnswerKind[] = ["text", "markdown", "heading", "code", "math", "diagram"];
const record = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);
const value = (v: unknown): v is RichValue =>
  typeof v === "string" ||
  typeof v === "boolean" ||
  (typeof v === "number" && Number.isFinite(v));
const own = (o: object, k: string) =>
  Object.prototype.hasOwnProperty.call(o, k);
const UNSAFE_KEYS = ["__proto__", "constructor", "prototype"];
const MAX_DATA_DEPTH = 8;
const MAX_DATA_ITEMS = 500;

/** Copy untrusted JSON (plugin results, stored rows) into bounded RichData. Nulls and
 * non-finite numbers are dropped, never coerced; anything deeper or wider is cut. */
export function richData(input: unknown, depth = 0): RichData | undefined {
  if (value(input)) return input;
  if (depth >= MAX_DATA_DEPTH) return undefined;
  if (Array.isArray(input))
    return input
      .slice(0, MAX_DATA_ITEMS)
      .map((item) => richData(item, depth + 1))
      .filter((item): item is RichData => item !== undefined);
  if (!record(input)) return undefined;
  const out: Record<string, RichData> = {};
  for (const [key, item] of Object.entries(input).slice(0, MAX_DATA_ITEMS)) {
    if (UNSAFE_KEYS.includes(key)) continue;
    const copied = richData(item, depth + 1);
    if (copied !== undefined)
      Object.defineProperty(out, key, { value: copied, enumerable: true, configurable: true, writable: true });
  }
  return out;
}
const isList = (v: unknown): v is readonly RichData[] => Array.isArray(v);
const isObject = (v: unknown): v is { readonly [key: string]: RichData } => record(v);

function inlineRichCloseStart(source: string, fence: string): number {
  const end = source.trimEnd().length;
  let start = end;
  while (start > 0 && source[start - 1] === fence[0]) start--;
  if (end - start < fence.length) return -1;
  const fenceStart = start;
  while (start > 0 && (source[start - 1] === " " || source[start - 1] === "\t")) start--;
  return start < fenceStart || source[start - 1] === "}" ? start : -1;
}

const RICH_ANSWER_FAST_CHECK_RE = /cindy-ui/i;

/** Split only explicit answer fences, never a cindy-ui example inside another fence. */
export function splitRichAnswer(source: string): RichPart[] {
  if (!source) return [];
  if (!RICH_ANSWER_FAST_CHECK_RE.test(source)) {
    return [{ kind: "markdown", key: 0, source, complete: false }];
  }
  const parts: RichPart[] = [];
  let cursor = 0,
    start = 0,
    richStart = -1;
  let richInlinePrefix = "";
  let fence: { char: string; count: number; rich: boolean } | undefined;
  // Line iteration preserves source offsets/keys as the tail grows.
  for (const line of source.split(/(?<=\n)/)) {
    const body = line.replace(/\r?\n$/, "");
    if (!fence) {
      const open = body.match(/^ {0,3}(`{3,}|~{3,})([^\r\n]*)$/);
      if (open) {
        const info = open[2].trim();
        const inlineRich = info.match(/^cindy-ui[ \t]+(\{[\s\S]*)$/i);
        const isRich = info.toLowerCase() === RICH_ANSWER_LANGUAGE || inlineRich !== null;
        if (isRich) {
          if (cursor > start)
            parts.push({
              kind: "markdown",
              key: start,
              source: source.slice(start, cursor),
              complete: true,
            });
          if (inlineRich) {
            const closeStart = inlineRichCloseStart(inlineRich[1], open[1]);
            if (closeStart !== -1) {
              parts.push({
                kind: "rich",
                key: cursor,
                source: inlineRich[1].slice(0, closeStart),
                complete: true,
              });
              start = cursor + line.length;
              cursor += line.length;
              continue;
            }
            richInlinePrefix = inlineRich[1] + (line.endsWith("\n") ? "\n" : "");
          } else {
            richInlinePrefix = "";
          }
          fence = {
            char: open[1][0],
            count: open[1].length,
            rich: true,
          };
          richStart = cursor;
          start = cursor + line.length;
        } else {
          fence = {
            char: open[1][0],
            count: open[1].length,
            rich: false,
          };
        }
      }
    } else if (
      new RegExp(`^ {0,3}${fence.char}{${fence.count},}\\s*$`).test(body)
    ) {
      if (fence.rich && richStart >= 0) {
        parts.push({
          kind: "rich",
          key: richStart,
          source: richInlinePrefix + source.slice(start, cursor),
          complete: true,
        });
        start = cursor + line.length;
        richStart = -1;
        richInlinePrefix = "";
      }
      fence = undefined;
    }
    cursor += line.length;
  }
  if (richStart >= 0)
    parts.push({
      kind: "rich",
      key: richStart,
      source: richInlinePrefix + source.slice(start),
      complete: false,
    });
  else if (start < source.length)
    parts.push({
      kind: "markdown",
      key: start,
      source: source.slice(start),
      complete: false,
    });
  return parts;
}
export const hasRichAnswer = (source: string): boolean =>
  splitRichAnswer(source).some((p) => p.kind === "rich");

/** One instance per answer fragment. Snapshot corrections rebuild; append-only deltas parse once. */
export class RichAnswerStream {
  private source = "";
  private offset = 0;
  private seq = 0;
  private nodes = new Map<string, RichNode>();
  private roots: string[] = [];
  /** Container id → implicit markdown child that received appended prose. */
  private implicitText = new Map<string, string>();
  private revision = 0;
  private issues = 0;
  private failedFinalLine: { offset: number; seq: number; issues: number } | null = null;
  private sourceTooLong = false;
  update(source: string, complete = false): RichDocument {
    if (!source.startsWith(this.source)) {
      this.source = "";
      this.offset = 0;
      this.seq = 0;
      this.nodes = new Map();
      this.roots = [];
      this.implicitText.clear();
      this.issues = 0;
      this.failedFinalLine = null;
      this.revision++;
    } else if (this.failedFinalLine && source.length > this.source.length && source.length <= MAX_SOURCE) {
      // Retry only the failed line. Earlier committed content can differ from
      // reparsing its source after malformed suffixes were already consumed.
      this.offset = this.failedFinalLine.offset;
      this.seq = this.failedFinalLine.seq;
      this.issues = this.failedFinalLine.issues;
      this.failedFinalLine = null;
    }
    if (source.length > MAX_SOURCE) {
      this.sourceTooLong = true;
      return this.snapshot();
    }
    this.sourceTooLong = false;
    this.source = source;
    this.nodes = new Map(this.nodes);
    let end: number;
    while ((end = source.indexOf("\n", this.offset)) !== -1) {
      this.line(source.slice(this.offset, end));
      this.failedFinalLine = null;
      this.offset = end + 1;
    }
    if (complete && this.offset < source.length) {
      const checkpoint = { offset: this.offset, seq: this.seq, issues: this.issues };
      const failed = !this.line(source.slice(this.offset));
      // A suffix after a committed tail is not a whole line and must not be
      // retried as one when later snapshots extend it.
      this.failedFinalLine = failed && (this.offset === 0 || source[this.offset - 1] === "\n") ? checkpoint : null;
      this.offset = source.length;
    }
    return this.snapshot();
  }
  private snapshot(): RichDocument {
    return {
      nodes: this.nodes,
      roots: this.roots,
      revision: this.revision,
      issues: this.sourceTooLong ? Math.max(1, this.issues) : this.issues,
    };
  }
  private line(line: string): boolean {
    if (!line.trim()) return true;
    try {
      const op: unknown = JSON.parse(line);
      if (!record(op) || !Number.isSafeInteger(op.seq) || Number(op.seq) < 1)
        throw Error("sequence");
      const seq = Number(op.seq);
      if (seq <= this.seq) return true;
      // A malformed or absent line leaves a numbering gap: committed content stays,
      // the missing operations are reported, and later lines still apply.
      this.issues += Math.min(seq - this.seq - 1, MAX_NODES);
      this.seq = seq;
      if (op.version !== undefined && op.version !== 1) throw Error("version");
      if (typeof op.id !== "string" || !ID.test(op.id)) throw Error("id");
      const current = this.nodes.get(op.id);
      const props = this.props(op.props, op.kind as RichAnswerKind);
      // Some real harness outputs place visual style beside props. Normalize once.
      if (record(op.style) && props.style === undefined)
        props.style = this.props(op.style);
      if (op.op === "create") {
        if (
          current ||
          this.nodes.size >= MAX_NODES ||
          !RICH_ANSWER_KINDS.includes(op.kind as RichAnswerKind)
        )
          throw Error("component");
        const parent =
          op.parent === undefined || op.parent === "root"
            ? null
            : this.nodes.get(String(op.parent));
        if (op.parent && op.parent !== "root" && !parent) throw Error("parent");
        if (parent && !CONTAINER_KINDS.includes(parent.kind))
          throw Error("leaf");
        const node: RichNode = {
          id: op.id,
          kind: op.kind as RichAnswerKind,
          props,
          children: [],
        };
        // The bounded depth also limits recursive React rendering.
        if (parent && this.depth(parent.id) >= MAX_DEPTH) throw Error("depth");
        this.nodes.set(node.id, node);
        const index = Number.isInteger(op.index)
          ? Math.max(0, Number(op.index))
          : Infinity;
        if (parent) {
          const children = [...parent.children];
          children.splice(index, 0, node.id);
          this.nodes.set(parent.id, { ...parent, children });
        } else {
          this.roots = [...this.roots];
          this.roots.splice(index, 0, node.id);
        }
        const inline = node.props.children;
        if (Array.isArray(inline) && CONTAINER_KINDS.includes(node.kind)) {
          delete node.props.children;
          this.attachInlineChildren(node.id, inline, this.depth(node.id) + 1);
        }
      } else if (op.op === "append") {
        if (!current || typeof op.text !== "string") throw Error("text");
        if (TEXT_PROP_KINDS.includes(current.kind)) {
          this.nodes.set(current.id, {
            ...current,
            props: {
              ...current.props,
              text: richString(current, "text") + op.text,
            },
          });
        } else if (CONTAINER_KINDS.includes(current.kind)) {
          // Models append prose straight to containers (session 66065272: five
          // appends onto stack/details lost their whole body). Containers render
          // no text, so the prose lands in one implicit markdown child per
          // container instead of being dropped, like the #7627 salvages.
          const existing = this.implicitText.get(current.id);
          const child = existing ? this.nodes.get(existing) : undefined;
          // Reuse only the implicit markdown child this container owns, and
          // only while it is still the last child: a rebuilt container may hold
          // a different node under the same id, and prose written into e.g. a
          // stat would never be displayed. Reusing a child that sits before
          // later children would also reorder the answer against the order the
          // model wrote it in.
          if (
            child &&
            child.kind === "markdown" &&
            current.children.at(-1) === existing
          ) {
            this.nodes.set(child.id, {
              ...child,
              props: {
                ...child.props,
                text: richString(child, "text") + op.text,
              },
            });
          } else {
            // Only creating a node is bounded by the node and depth limits;
            // appending to an existing child needs neither.
            if (
              this.nodes.size >= MAX_NODES ||
              this.depth(current.id) >= MAX_DEPTH
            )
              throw Error("depth");
            const id = this.inlineChildId(current.id, 1);
            this.nodes.set(id, {
              id,
              kind: "markdown",
              props: this.props({ text: op.text }, "markdown"),
              children: [],
            });
            this.nodes.set(current.id, {
              ...current,
              children: [...current.children, id],
            });
            this.implicitText.set(current.id, id);
          }
        } else throw Error("text");
      } else if (op.op === "patch") {
        if (!current) throw Error("target");
        this.nodes.set(current.id, {
          ...current,
          props: { ...current.props, ...props },
        });
      } else if (op.op === "remove") {
        if (!current) throw Error("target");
        const remove = (id: string) => {
          this.nodes.get(id)?.children.forEach(remove);
          this.nodes.delete(id);
          // The subtree is gone; its implicit-text mapping must not be reused.
          this.implicitText.delete(id);
        };
        remove(current.id);
        for (const [container, child] of this.implicitText)
          if (!this.nodes.has(child)) this.implicitText.delete(container);
        this.roots = this.roots.filter((id) => id !== current.id);
        for (const [id, node] of this.nodes)
          if (node.children.includes(current.id))
            this.nodes.set(id, {
              ...node,
              children: node.children.filter((x) => x !== current.id),
            });
      } else if (op.op === "move") {
        if (!current) throw Error("target");
        const parent =
          op.parent === "root" ? null : this.nodes.get(String(op.parent));
        if (op.parent !== "root" && !parent) throw Error("parent");
        if (
          parent &&
          (![
            "stack",
            "row",
            "grid",
            "group",
            "form",
            "details",
            "tabs",
          ].includes(parent.kind) ||
            this.descendant(current.id, parent.id))
        )
          throw Error("cycle");
        const height = (id: string): number =>
          1 + Math.max(0, ...(this.nodes.get(id)?.children.map(height) ?? []));
        if (
          (parent ? this.depth(parent.id) : 0) + height(current.id) >
          MAX_DEPTH
        )
          throw Error("depth");
        this.roots = this.roots.filter((id) => id !== current.id);
        for (const [id, node] of this.nodes)
          if (node.children.includes(current.id))
            this.nodes.set(id, {
              ...node,
              children: node.children.filter((x) => x !== current.id),
            });
        const index = Number.isInteger(op.index)
          ? Math.max(0, Number(op.index))
          : Infinity;
        if (parent) {
          const node = this.nodes.get(parent.id)!;
          const children = [...node.children];
          children.splice(index, 0, current.id);
          this.nodes.set(node.id, { ...node, children });
        } else {
          this.roots = [...this.roots];
          this.roots.splice(index, 0, current.id);
        }
      } else throw Error("operation");
      this.revision++;
      return true;
    } catch {
      this.issues++;
      return false;
    }
  }
  /** #7627: children written inline in `props` become the child nodes they were meant to be. */
  private attachInlineChildren(
    parentId: string,
    drafts: unknown[],
    childDepth: number,
  ) {
    const parent = this.nodes.get(parentId);
    if (!parent) return;
    const children = [...parent.children];
    drafts.forEach((draft, offset) => {
      // Inline children are already part of the document the reader sees, so a
      // drop here is missing content: report it like a rejected operation.
      const dropped = () => {
        this.issues++;
      };
      if (
        !record(draft) ||
        !RICH_ANSWER_KINDS.includes(draft.kind as RichAnswerKind) ||
        childDepth > MAX_DEPTH ||
        this.nodes.size >= MAX_NODES
      ) {
        dropped();
        return;
      }
      // One unreadable draft must not take its siblings down with it.
      let props: Record<string, unknown>;
      try {
        props = this.props(
          draft.props ?? (typeof draft.text === "string" ? { text: draft.text } : {}),
          draft.kind as RichAnswerKind,
        );
      } catch {
        dropped();
        return;
      }
      // A draft may name itself (`{id:"second"}`); `tabs.props.default` points at
      // that id, so a declared id wins while it is still free.
      const declared =
        typeof draft.id === "string" && ID.test(draft.id) && !this.nodes.has(draft.id);
      const id = declared ? (draft.id as string) : this.inlineChildId(parentId, offset + 1);
      this.nodes.set(id, {
        id,
        kind: draft.kind as RichAnswerKind,
        props,
        children: [],
      });
      children.push(id);
      // `children` may sit on the draft itself (`{kind:"stack",children:[...]}`) or
      // inside its props; both mean the same thing and both keep nesting bounded.
      const nested = Array.isArray(draft.children) ? draft.children : props.children;
      if (Array.isArray(nested) && CONTAINER_KINDS.includes(draft.kind as RichAnswerKind)) {
        delete props.children;
        this.attachInlineChildren(id, nested, childDepth + 1);
      }
    });
    this.nodes.set(parentId, { ...parent, children });
  }
  private inlineChildId(parentId: string, ordinal: number) {
    // The id grammar caps ids at 80 characters, so the suffix gets the room first.
    for (let attempt = 1; ; attempt++) {
      const suffix = attempt === 1 ? `-${ordinal}` : `-${ordinal}-${attempt}`;
      const id = `${parentId.slice(0, 80 - suffix.length)}${suffix}`;
      if (!this.nodes.has(id)) return id;
    }
  }
  private props(v: unknown, kind?: RichAnswerKind): Record<string, unknown> {
    if (v === undefined) return {};
    // Models write the text straight into props (`"props": "hello"`); the protocol
    // default keeps that block readable instead of dropping the whole node (#7627).
    if (typeof v === "string") {
      // Only kinds that render `props.text` take a bare string; anywhere else the
      // text would be stored and never shown, so the draft counts as unreadable.
      if (kind && !TEXT_PROP_KINDS.includes(kind)) throw Error("props");
      // The limit is on the node that gets stored and replayed, which is the
      // object below: escaping can make it longer than the incoming string.
      const text = { text: v };
      if (JSON.stringify(text).length > 65_536) throw Error("props");
      return text;
    }
    if (!record(v) || JSON.stringify(v).length > 65_536) throw Error("props");
    return Object.fromEntries(
      Object.entries(v).filter(
        ([key]) => !["__proto__", "constructor", "prototype"].includes(key),
      ),
    );
  }
  private descendant(root: string, id: string): boolean {
    return (
      root === id ||
      !!this.nodes
        .get(root)
        ?.children.some((child) => this.descendant(child, id))
    );
  }
  private depth(id: string): number {
    for (const node of this.nodes.values())
      if (node.children.includes(id)) return 1 + this.depth(node.id);
    return 1;
  }
}
export function richString(node: RichNode, key: string, fallback = ""): string {
  return typeof node.props[key] === "string"
    ? (node.props[key] as string)
    : fallback;
}
export function richNumber(
  node: RichNode,
  key: string,
  fallback: number,
): number {
  const v = node.props[key];
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}
export function richOptions(
  node: RichNode,
): { label: string; value: string }[] {
  return Array.isArray(node.props.options)
    ? node.props.options
        .slice(0, 100)
        .filter(record)
        .filter(
          (x) => typeof x.label === "string" && typeof x.value === "string",
        )
        .map((x) => ({ label: String(x.label), value: String(x.value) }))
    : [];
}
export function richDefaults(
  document: RichDocument,
): Record<string, RichData> {
  return Object.fromEntries(
    [...document.nodes.values()]
      .filter((n) =>
        ["input", "range", "select", "check", "tabs", "details"].includes(
          n.kind,
        ) || (n.kind === "table" && typeof n.props.bind === "string") || n.kind === "annotate",
      )
      .map((n) => [
        richString(n, "bind", n.id),
        n.kind === "table" || n.kind === "annotate"
          ? (isList(richData(n.props.default)) ? richData(n.props.default)! : [])
          : value(n.props.default)
          ? n.props.default
          : n.kind === "check" || n.kind === "details"
            ? false
            : n.kind === "range"
              ? richNumber(n, "min", 0)
              : "",
      ]),
  );
}

export interface RichTableColumn {
  key: string;
  label: string;
  input?: "text" | "number" | "date" | "select";
  options: { label: string; value: string }[];
  value?: unknown;
  /** Row field holding a web address; the cell opens it. */
  link?: string;
}
const MAX_TABLE_ROWS = 200;
export function richTableColumns(node: RichNode): RichTableColumn[] {
  if (!Array.isArray(node.props.columns)) return [];
  return node.props.columns.slice(0, 20).filter(record).flatMap((column) => {
    if (typeof column.key !== "string" || !ID.test(column.key)) return [];
    const input = ["text", "number", "date", "select"].includes(String(column.input))
      ? (column.input as RichTableColumn["input"])
      : undefined;
    return [{
      key: column.key,
      label: typeof column.label === "string" ? column.label : column.key,
      ...(input ? { input } : {}),
      options: richOptions({ ...node, props: { options: column.options } }),
      ...(column.value !== undefined ? { value: column.value } : {}),
      ...(typeof column.link === "string" && ID.test(column.link) ? { link: column.link } : {}),
    }];
  });
}
/** Rows with calculated columns filled in. `row.<key>` refers to the same row. */
function materializeRows(
  node: RichNode,
  rows: RichData | undefined,
  values: RichValues,
  resolve?: (id: string) => RichData | undefined,
): RichData[] | undefined {
  if (!isList(rows)) return undefined;
  const computed = richTableColumns(node).filter((column) => column.value !== undefined);
  return rows.slice(0, MAX_TABLE_ROWS).filter(isObject).map((row) => {
    if (!computed.length) return row;
    const scope: Record<string, RichData | undefined> = Object.assign(Object.create(null), values, { row });
    const next: Record<string, RichData> = { ...row };
    for (const column of computed) {
      const result = evaluateRichExpression(column.value, scope, 0, resolve);
      if (result !== undefined) next[column.key] = result;
      else delete next[column.key];
    }
    return next;
  });
}
/** Resolve inputs and calculated node references from one document snapshot.
 * Forward references are supported; cycles and missing values stay unavailable. */
export function richResolvedValues(
  document: RichDocument,
  edited: RichValues = {},
): RichValues {
  const values: Record<string, RichData | undefined> = {
    ...richDefaults(document),
    ...edited,
  };
  const visiting = new Set<string>();
  const resolve = (id: string): RichData | undefined => {
    if (own(values, id)) return values[id];
    if (visiting.has(id) || visiting.size >= MAX_DEPTH) return undefined;
    const node = document.nodes.get(id);
    if (!node || !["stat", "text", "heading"].includes(node.kind))
      return undefined;
    visiting.add(id);
    const result = richEvaluate(
      node.props.value ?? node.props.text,
      values,
      0,
      resolve,
    );
    visiting.delete(id);
    Object.defineProperty(values, id, {
      value: result,
      enumerable: true,
      configurable: true,
    });
    return result;
  };
  // Editable tables expose their rows with calculated columns, so totals can sum them.
  for (const node of document.nodes.values()) {
    const bind = node.kind === "table" ? node.props.bind : undefined;
    if (typeof bind === "string" && ID.test(bind))
      values[bind] = materializeRows(node, values[bind], values, resolve) ?? [];
  }
  for (const node of document.nodes.values()) resolve(node.id);
  return values;
}

export const RICH_EXPRESSION_ARGUMENT_LIMIT = 32;
type RichEvaluationIssue = "sendTooManyArguments" | "sendValueUnavailable";

/** Whitelisted arithmetic, never JavaScript. Unavailable values cannot coerce to zero. */
export function richEvaluate(
  expr: unknown,
  values: RichValues,
  depth = 0,
  resolve?: (id: string) => RichData | undefined,
): RichData | undefined {
  return evaluateRichExpression(expr, values, depth, resolve);
}

/** `{ref:"budget.departments.0.remaining"}` reads into lists and objects. Binding ids
 * cannot contain dots, so a whole-key match always wins over a path. */
function lookupRef(
  ref: string,
  values: RichValues,
  resolve?: (id: string) => RichData | undefined,
): RichData | undefined {
  const read = (key: string) => (own(values, key) ? values[key] : resolve?.(key));
  const whole = read(ref);
  if (whole !== undefined || !ref.includes(".")) return whole;
  const [head, ...path] = ref.split(".");
  let current: RichData | undefined = read(head);
  for (const segment of path) {
    if (isList(current) && /^\d+$/.test(segment)) current = current[Number(segment)];
    else if (isObject(current) && own(current, segment) && !UNSAFE_KEYS.includes(segment)) current = current[segment];
    else return undefined;
  }
  return current;
}

const MAX_LIST_ITEMS = 500;
const scalarText = (v: RichData | undefined) => (value(v) ? String(v) : "");
const field = (item: RichData, key: string): RichData | undefined =>
  key === "" ? item : isObject(item) && own(item, key) && !UNSAFE_KEYS.includes(key) ? item[key] : undefined;
/** Interactive narrowing without code: an empty choice or query keeps the whole list.
 * - filter(list, field, value): items whose field equals value
 * - search(list, text, ...fields): case-insensitive match in the given fields (all text fields if none)
 * - sort(list, field, "desc"?): numbers numerically, text by locale */
function listOperation(op: string, args: readonly RichData[]): RichData | undefined {
  const [list, ...rest] = args;
  if (!isList(list)) return undefined;
  const items = list.slice(0, MAX_LIST_ITEMS);
  if (op === "filter") {
    const [key, wanted] = rest;
    if (rest.length !== 2 || typeof key !== "string" || !value(wanted)) return undefined;
    if (wanted === "") return items;
    return items.filter((item) => scalarText(field(item, key)) === String(wanted));
  }
  if (op === "search") {
    const [query, ...keys] = rest;
    if (!value(query) || keys.some((key) => typeof key !== "string")) return undefined;
    const needle = String(query).trim().toLocaleLowerCase();
    if (!needle) return items;
    return items.filter((item) => {
      const fields = keys.length ? (keys as string[]).map((key) => field(item, key))
        : isObject(item) ? Object.values(item) : [item];
      return fields.some((v) => scalarText(v).toLocaleLowerCase().includes(needle));
    });
  }
  if (op === "sort") {
    const [key, order] = rest;
    if (typeof key !== "string" || rest.length > 2 || (order !== undefined && order !== "asc" && order !== "desc")) return undefined;
    const sign = order === "desc" ? -1 : 1;
    return [...items].sort((a, b) => {
      const x = field(a, key), y = field(b, key);
      const nx = typeof x === "number" ? x : Number.NaN, ny = typeof y === "number" ? y : Number.NaN;
      if (Number.isFinite(nx) && Number.isFinite(ny)) return (nx - ny) * sign;
      return scalarText(x).localeCompare(scalarText(y)) * sign;
    });
  }
  return undefined;
}

function evaluateRichExpression(
  expr: unknown,
  values: RichValues,
  depth: number,
  resolve?: (id: string) => RichData | undefined,
  reportIssue?: (issue: RichEvaluationIssue) => void,
): RichData | undefined {
  if (value(expr)) return expr;
  // A literal list (e.g. static rows passed to filter) is data, not an expression.
  if (Array.isArray(expr)) return richData(expr);
  if (!record(expr) || depth > 16) return undefined;
  if (typeof expr.ref === "string") {
    const result = lookupRef(expr.ref, values, resolve);
    if (result === undefined) reportIssue?.("sendValueUnavailable");
    return result;
  }
  if (!Array.isArray(expr.args)) return undefined;
  if (expr.args.length > RICH_EXPRESSION_ARGUMENT_LIMIT) {
    reportIssue?.("sendTooManyArguments");
    return undefined;
  }
  const evaluate = (x: unknown) => evaluateRichExpression(x, values, depth + 1, resolve, reportIssue);
  // Evaluate only the selected branch: an unused forward reference is harmless.
  if (expr.op === "if") {
    if (expr.args.length !== 3) return undefined;
    const condition = evaluate(expr.args[0]);
    return condition === undefined
      ? undefined
      : evaluate(expr.args[condition ? 1 : 2]);
  }
  const listed = expr.args.map(evaluate);
  if (listed.some((x) => x === undefined)) return undefined;
  // List helpers are the only operations that accept lists; everything else stays scalar.
  if (expr.op === "len") {
    const [target] = listed;
    return listed.length === 1 && (isList(target) || typeof target === "string") ? target.length : undefined;
  }
  if (expr.op === "sum") {
    const [list, field] = listed;
    if (!isList(list) || listed.length > 2 || (listed.length === 2 && typeof field !== "string")) return undefined;
    let total = 0;
    for (const item of list) {
      const raw = typeof field === "string" ? (isObject(item) && own(item, field) ? item[field] : undefined) : item;
      if (raw === undefined || raw === "") continue; // a blank new row adds nothing
      const n = value(raw) ? Number(raw) : NaN;
      if (!Number.isFinite(n)) return undefined;
      total += n;
    }
    return total;
  }
  if (expr.op === "filter" || expr.op === "search" || expr.op === "sort") return listOperation(String(expr.op), listed as RichData[]);
  if (expr.op === "json") {
    if (listed.length !== 1) return undefined;
    const text = JSON.stringify(listed[0]);
    return text.length <= 16_000 ? text : undefined;
  }
  if (listed.some((x) => !value(x))) return undefined;
  const args = listed as RichValue[];
  if (expr.op === "round") {
    const digits = args.length > 1 ? Number(args[1]) : 0;
    const n = Number(args[0]);
    if (args.length > 2 || !Number.isFinite(n) || !Number.isInteger(digits) || digits < 0 || digits > 6) return undefined;
    return Number(n.toFixed(digits));
  }
  if (expr.op === "concat") {
    // Computed references may share and repeatedly double strings. Bound the
    // result before allocating it, just like an individual node props payload.
    if (
      args.reduce<number>((size, arg) => size + String(arg).length, 0) > 65_536
    )
      return undefined;
    return args.join("");
  }
  if (
    ["eq", "lt", "gt", "sub", "div"].includes(String(expr.op)) &&
    args.length !== 2
  )
    return undefined;
  if (expr.op === "eq") return args[0] === args[1];
  if (args.length === 0 || args.some((x) => typeof x === "string" && !x.trim()))
    return undefined;
  const nums = args.map(Number);
  if (!nums.every(Number.isFinite)) return undefined;
  let result: number;
  switch (expr.op) {
    case "add":
      result = nums.reduce((a, b) => a + b, 0);
      break;
    case "mul":
      result = nums.reduce((a, b) => a * b, 1);
      break;
    case "sub":
      result = nums[0] - nums[1];
      break;
    case "div":
      result = nums[0] / nums[1];
      break;
    case "min":
      result = Math.min(...nums);
      break;
    case "max":
      result = Math.max(...nums);
      break;
    case "lt":
      return nums[0] < nums[1];
    case "gt":
      return nums[0] > nums[1];
    default:
      return undefined;
  }
  return Number.isFinite(result) ? result : undefined;
}
/** Text-like display value. Lists and objects are data, not prose, so they read as unavailable. */
export function richValue(
  node: RichNode,
  values: RichValues,
): RichValue | undefined {
  const result = richEvaluate(node.props.value ?? node.props.text ?? "", values);
  return value(result) ? result : undefined;
}
/** Numbers read like the rest of the answer: grouped digits, no float noise. */
/** Text typed into a number field. It becomes a number only once the text is already the
 * number's plain form, so partial input ("-", "1.", "1.0") stays as typed while editing;
 * calculations still read numeric text. */
export function richNumberInput(text: string): RichData {
  const trimmed = text.trim();
  const n = Number(trimmed);
  return trimmed !== "" && Number.isFinite(n) && String(n) === trimmed ? n : text;
}

export function richDisplay(v: RichData | undefined): string {
  if (v === undefined) return "";
  if (typeof v === "number") {
    const text = Number.isInteger(v) ? v.toLocaleString() : Number(v.toFixed(6)).toLocaleString(undefined, { maximumFractionDigits: 6 });
    // Phone JS engines without full Intl return bare digits; group them the same way.
    if (Math.abs(v) < 1000 || !/^-?\d+(\.\d+)?$/.test(text)) return text;
    const [whole, fraction] = text.split(".");
    return whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",") + (fraction ? `.${fraction}` : "");
  }
  if (value(v)) return String(v);
  return "";
}
export function richLabel(node: RichNode, values: RichValues): string {
  const result = richValue(node, values);
  return result === undefined
    ? "—"
    : richString(node, "prefix") + (node.kind === "stat" ? richDisplay(result) : String(result)) + richString(node, "suffix");
}
/** Component-local pending/error display; unaffected prose and controls remain usable. */
export function richCalculationUnavailable(
  node: RichNode,
  values: RichValues,
): boolean {
  if (["stat", "text", "heading", "badge"].includes(node.kind))
    return richValue(node, values) === undefined;
  if (node.kind !== "chart") return false;
  if (!Array.isArray(node.props.data)) return node.props.data !== undefined && !isList(richEvaluate(node.props.data, values));
  return node.props.data.some((item) => {
      if (!record(item)) return true;
      const result = richEvaluate(item.value, values);
      return (
        result === undefined ||
        (typeof result === "string" && !result.trim()) ||
        !Number.isFinite(Number(result))
      );
    });
}

/** Rows to show: an editable table's bound rows, or `rows` (a list or an expression such as
 * `{ref:"budget.departments"}`). Calculated columns are filled in either way. */
export function richTableRows(node: RichNode, values: RichValues): RichData[] {
  const bind = node.props.bind;
  if (typeof bind === "string" && ID.test(bind)) return isList(values[bind]) ? values[bind] as RichData[] : [];
  const source = Array.isArray(node.props.rows)
    ? richData(node.props.rows)
    : richEvaluate(node.props.rows, values);
  return materializeRows(node, source, values) ?? [];
}

export type RichStepStatus = "done" | "current" | "pending" | "failed";
export interface RichStep { label: string; status: RichStepStatus; detail: string }
const STEP_STATUS: Record<string, RichStepStatus> = {
  done: "done", complete: "done", completed: "done", approved: "done", success: "done", passed: "done",
  current: "current", active: "current", running: "current", in_progress: "current", processing: "current", reviewing: "current",
  failed: "failed", rejected: "failed", error: "failed", cancelled: "failed", canceled: "failed", denied: "failed",
};
/** Progress steps from a list or from plugin data (`{ref:"request.request.steps"}`). */
export function richSteps(node: RichNode, values: RichValues): RichStep[] {
  const source = Array.isArray(node.props.items) ? richData(node.props.items) : richEvaluate(node.props.items, values);
  if (!isList(source)) return [];
  return source.slice(0, 50).filter(isObject).map((item) => {
    const text = (key: string) => (value(item[key]) ? String(item[key]) : "");
    return {
      label: text("label") || text("name") || text("title"),
      status: STEP_STATUS[text("status").toLowerCase()] ?? "pending",
      detail: text("detail") || [text("approver"), text("at"), text("comment")].filter(Boolean).join(" · "),
    };
  }).filter((step) => step.label);
}

const MAX_REPEAT = 100;
/** `repeat` draws its children once per list item. Inside, `{ref:"item.field"}` reads the
 * current item (or the name given in `as`) and `itemIndex` its position. Controls inside a
 * repeat share one binding, so repeats are for showing data and per-item actions. */
/** Copies a chain of nested lists may produce in total. Each level records how many
 * copies its ancestors made (`$repeat` in the scope), so four nested 100-item lists stop
 * at this total instead of multiplying to 100 million — the same in every re-render and
 * in copied text. */
const MAX_REPEAT_TOTAL = 1000;
const REPEAT_LOAD = "$repeat";
export function richRepeat(node: RichNode, values: RichValues): { items: RichData[]; as: string } {
  const as = typeof node.props.as === "string" && ID.test(node.props.as) ? node.props.as : "item";
  const source = Array.isArray(node.props.items) ? richData(node.props.items) : richEvaluate(node.props.items, values);
  const ancestors = Math.max(1, Number(values[REPEAT_LOAD]) || 1);
  const room = Math.floor(MAX_REPEAT_TOTAL / ancestors);
  return { items: isList(source) ? source.slice(0, Math.min(MAX_REPEAT, room)) : [], as };
}
/** Scope of one copy; pass the list's length so nested lists know how many copies exist. */
export function richRepeatScope(values: RichValues, as: string, item: RichData, index: number, count = 1): RichValues {
  const ancestors = Math.max(1, Number(values[REPEAT_LOAD]) || 1);
  return { ...values, [as]: item, [`${as}Index`]: index, [REPEAT_LOAD]: ancestors * Math.max(1, count) };
}

/** The answer's current width in px, readable as `{ref:"$width"}`. Hosts set it from the
 * space the answer actually has (window, split view, folded screen, full-screen view) and
 * update it live, so an answer can lay itself out like a responsive page. Binding ids
 * cannot start with "$", so answers cannot overwrite it. */
export const RICH_WIDTH = "$width";
/** Width assumed where nothing is displayed (copied text, chat channels). */
export const RICH_TEXT_WIDTH = 720;
export function richWithWidth(values: RichValues, width: number | undefined): RichValues {
  return width && Number.isFinite(width) && width > 0 ? { ...values, [RICH_WIDTH]: Math.round(width) } : values;
}
/** Props that shape layout may be expressions (usually of $width); the rest keep their
 * own evaluation. A result that cannot be computed falls back to the prop's default. */
const RESPONSIVE_PROPS = ["columns", "mobileColumns", "weights", "direction", "layout", "variant", "hidden", "height"] as const;
export function richLaidOut(node: RichNode, values: RichValues): RichNode {
  const style = record(node.props.style) ? node.props.style : undefined;
  const dynamic = (v: unknown) => record(v) && (typeof v.ref === "string" || typeof v.op === "string");
  if (!RESPONSIVE_PROPS.some((key) => dynamic(node.props[key])) && !(style && Object.values(style).some(dynamic))) return node;
  const props: Record<string, unknown> = { ...node.props };
  for (const key of RESPONSIVE_PROPS) {
    if (!dynamic(props[key])) continue;
    const result = richEvaluate(props[key] as RichData, values);
    if (result === undefined) delete props[key];
    else props[key] = result;
  }
  if (style) {
    const next: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(style)) {
      if (!dynamic(v)) { next[key] = v; continue; }
      const result = richEvaluate(v as RichData, values);
      if (result !== undefined && !isList(result) && !isObject(result)) next[key] = result;
    }
    props.style = next;
  }
  return { ...node, props: props as RichNode["props"] };
}
/** `hidden: true` (usually an expression of $width) leaves a node out, so an answer can
 * offer a wide and a narrow version of the same part. */
export const richHidden = (node: RichNode): boolean => node.props.hidden === true;
/** A container as shown now: hidden children give up their column, tab and (when ratios
 * are given per child) their width ratio. Children not streamed in yet keep their slot. */
export function richShownLayout(node: RichNode, isHidden: (id: string) => boolean): RichNode {
  const keep = node.children.map((id) => !isHidden(id));
  if (keep.every(Boolean)) return node;
  const weights = Array.isArray(node.props.weights) && node.props.weights.length === node.children.length
    ? node.props.weights.filter((_, i) => keep[i]) : node.props.weights;
  return { ...node, children: node.children.filter((_, i) => keep[i]), props: { ...node.props, weights } };
}

/** Web and mail links only; answers cannot open local paths or app URLs. */
export function richSafeUrl(v: RichData | undefined): string | undefined {
  if (typeof v !== "string") return undefined;
  const url = v.trim();
  return url.length <= 2048 && /^(https?:\/\/[^\s]+|mailto:[^\s]+)$/i.test(url) ? url : undefined;
}
/** `button` with `open`: opens the address in the browser. Nothing is sent or called. */
export function richOpenTarget(node: RichNode, values: RichValues): string | undefined {
  return node.props.open === undefined ? undefined : richSafeUrl(richEvaluate(node.props.open, values));
}

export type RichMarkType = "point" | "box" | "brush" | "arrow";
/** One annotation in image coordinates normalized to 0–1. `id` (A1, A2, …) lets the user
 * refer to it in text; the list is the annotate component's bound value. */
export interface RichMark {
  id: string;
  type: RichMarkType;
  x: number;
  y: number;
  w?: number;
  h?: number;
  x2?: number;
  y2?: number;
  points?: [number, number][];
  note?: string;
}
export const RICH_MARK_TYPES: readonly RichMarkType[] = ["point", "box", "brush", "arrow"];
const unit = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : undefined);
export function richMarks(v: RichData | undefined): RichMark[] {
  if (!isList(v)) return [];
  return v.slice(0, 50).filter(isObject).flatMap((m): RichMark[] => {
    const type = RICH_MARK_TYPES.find((t) => t === m.type);
    const x = unit(m.x), y = unit(m.y);
    if (!type || x === undefined || y === undefined || typeof m.id !== "string" || !ID.test(m.id)) return [];
    const mark: RichMark = { id: m.id, type, x, y };
    if (type === "box") { mark.w = unit(m.w) ?? 0; mark.h = unit(m.h) ?? 0; }
    if (type === "arrow") { mark.x2 = unit(m.x2) ?? x; mark.y2 = unit(m.y2) ?? y; }
    if (type === "brush" && isList(m.points))
      mark.points = m.points.slice(0, 400).flatMap((pt) =>
        isList(pt) && unit(pt[0]) !== undefined && unit(pt[1]) !== undefined ? [[unit(pt[0])!, unit(pt[1])!] as [number, number]] : []);
    if (typeof m.note === "string" && m.note.trim()) mark.note = m.note.trim().slice(0, 500);
    return [mark];
  });
}
/** Marks are stored as the component's bound value. */
const r3 = (n: number) => Math.round(n * 1000) / 1000;
/** Stored as the component's bound value, rounded to 0.1% so sent text stays short. */
/** Drops points that lie within ~0.3% of the stroke's shape, so a hand-drawn line
 * reaches the conversation as a handful of points instead of every pointer sample. */
function simplifyStroke(points: readonly (readonly [number, number])[], tolerance = 0.003): [number, number][] {
  if (points.length < 3) return points.map(([x, y]) => [x, y]);
  const keep = new Array<boolean>(points.length).fill(false);
  keep[0] = keep[points.length - 1] = true;
  const stack: [number, number][] = [[0, points.length - 1]];
  while (stack.length) {
    const [first, last] = stack.pop()!;
    const [ax, ay] = points[first], [bx, by] = points[last];
    const dx = bx - ax, dy = by - ay, lengthSquared = dx * dx + dy * dy;
    let far = -1, distance = tolerance;
    for (let i = first + 1; i < last; i += 1) {
      const [px, py] = points[i];
      // Distance to the segment, not the infinite line: a stroke that runs out and back
      // keeps its far end.
      const t = lengthSquared ? Math.min(1, Math.max(0, ((px - ax) * dx + (py - ay) * dy) / lengthSquared)) : 0;
      const d = Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
      if (d > distance) { distance = d; far = i; }
    }
    if (far > 0) { keep[far] = true; stack.push([first, far], [far, last]); }
  }
  return points.flatMap(([x, y], i) => keep[i] ? [[x, y] as [number, number]] : []);
}
export const richMarksValue = (marks: readonly RichMark[]): RichData => marks.map((m) => ({
  ...m, x: r3(m.x), y: r3(m.y),
  ...(m.w !== undefined ? { w: r3(m.w) } : {}), ...(m.h !== undefined ? { h: r3(m.h) } : {}),
  ...(m.x2 !== undefined ? { x2: r3(m.x2) } : {}), ...(m.y2 !== undefined ? { y2: r3(m.y2) } : {}),
  ...(m.points ? { points: simplifyStroke(m.points).map(([x, y]) => [r3(x), r3(y)]) } : {}),
})) as unknown as RichData;
/** Canvas height showing the whole image at the available width, kept between `min`
 * and `max`: a wide photo on a phone has no empty bands, a tall one does not fill the
 * screen. Before the image loads, a neutral height that fits every screen. */
export function richStageHeight(natural: { w: number; h: number } | null, width: number, max: number, min = 160): number {
  if (!natural || !width) return Math.min(max, 240);
  return Math.round(Math.min(max, Math.max(min, natural.h * Math.min(1, width / natural.w))));
}
/** Tools offered by an annotate component; all by default. */
export function richMarkTools(node: RichNode): RichMarkType[] {
  const tools = Array.isArray(node.props.tools) ? node.props.tools.filter((t): t is RichMarkType => RICH_MARK_TYPES.includes(t as RichMarkType)) : [];
  return tools.length ? [...new Set(tools)] : [...RICH_MARK_TYPES];
}
/** Next free label, so ids stay stable when earlier marks are deleted. */
export function richNextMarkId(marks: readonly RichMark[]): string {
  const used = new Set(marks.map((m) => m.id));
  for (let i = 1; ; i += 1) if (!used.has(`A${i}`)) return `A${i}`;
}

/** Chart points from literal data or from a list (`data:{ref:"budget.departments"}`). */
export function richChart(
  node: RichNode,
  values: RichValues,
): { label: string; value: number }[] {
  if (!Array.isArray(node.props.data)) {
    const list = richEvaluate(node.props.data, values);
    if (!isList(list)) return [];
    const labelKey = richString(node, "labelKey", "label"), valueKey = richString(node, "valueKey", "value");
    return list.slice(0, 100).filter(isObject).map((item) => ({
      label: value(item[labelKey]) ? String(item[labelKey]) : "",
      value: value(item[valueKey]) && item[valueKey] !== "" ? Number(item[valueKey]) : NaN,
    })).filter((item) => Number.isFinite(item.value));
  }
  return node.props.data
    .slice(0, 100)
    .filter(record)
    .map((item) => {
      const result = richEvaluate(item.value, values);
      return {
        label: typeof item.label === "string" ? item.label : "",
        value: value(result) ? Number(result) : NaN,
      };
    })
    .filter((item) => Number.isFinite(item.value));
}

export function richAction(
  node: RichNode,
  values: RichValues,
): Record<string, RichData> {
  const action = node.props.set;
  if (!record(action)) return {};
  const changes: Record<string, RichData> = {};
  for (const [key, expr] of Object.entries(action)
    .filter(([key]) => ID.test(key))
    .slice(0, 100)) {
    const result = richEvaluate(expr, values);
    if (result === undefined) return {}; // an invalid form cannot partially apply
    Object.defineProperty(changes, key, {
      value: result,
      enumerable: true,
      configurable: true,
    });
  }
  return changes;
}

export type RichSendIssue = RichEvaluationIssue | "sendTextUnavailable";

/** Optional message action. The host supplies the current conversation; generated
 * content cannot select a recipient, tool or command. Nothing runs on value changes. */
export function richSendPreview(node: RichNode, values: RichValues): {
  text?: string;
  issue?: RichSendIssue;
} {
  if (node.kind !== "button" && node.kind !== "form") return {};
  let issue: RichEvaluationIssue | undefined;
  const text = evaluateRichExpression(node.props.send, values, 0, undefined, reason => { issue ??= reason; });
  if (typeof text === "string" && text.trim() && text.length <= 16_000) return { text: text.trim() };
  // An empty message means the form has not been filled in yet: the button stays
  // disabled without an error line.
  if (!issue && typeof text === "string" && !text.trim()) return {};
  return { issue: issue ?? "sendTextUnavailable" };
}

export function richSendText(node: RichNode, values: RichValues): string | undefined {
  return richSendPreview(node, values).text;
}

/** A plugin tool the current Agent can already call. The host decides permission,
 * plugin visibility and execution; the answer only names the tool and its arguments. */
export interface RichCallRequest {
  plugin: string;
  /** Only when two installed plugins share an id, as with ghost_call. */
  namespace?: string;
  tool: string;
  args: { [key: string]: RichData };
}
/** IPC / device-link channel executed by the computer that runs the task. */
export const RICH_ANSWER_CALL_CHANNEL = "maker:answer-plugin-call:v1";
export type RichCallIssue = RichEvaluationIssue | "callUnavailable";
const PLUGIN_REF = /^[a-zA-Z0-9][a-zA-Z0-9._:@/-]{0,127}$/;
const TOOL_NAME = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;
/** Literal lists and objects may hold expressions, e.g. items:[{name:"…",quantity:{ref:"qty"}}]. */
function evaluateArgs(
  input: unknown,
  values: RichValues,
  depth: number,
  report: (issue: RichEvaluationIssue) => void,
): RichData | undefined {
  if (depth > MAX_DATA_DEPTH) return undefined;
  if (Array.isArray(input)) {
    const out: RichData[] = [];
    for (const item of input.slice(0, MAX_DATA_ITEMS)) {
      const next = evaluateArgs(item, values, depth + 1, report);
      if (next === undefined) return undefined;
      out.push(next);
    }
    return out;
  }
  if (record(input) && (typeof input.ref === "string" || typeof input.op === "string"))
    return evaluateRichExpression(input, values, 0, undefined, report);
  if (record(input)) {
    const out: Record<string, RichData> = {};
    for (const [key, item] of Object.entries(input).slice(0, MAX_DATA_ITEMS)) {
      if (UNSAFE_KEYS.includes(key)) continue;
      const next = evaluateArgs(item, values, depth + 1, report);
      if (next === undefined) return undefined;
      out[key] = next;
    }
    return out;
  }
  return value(input) ? input : undefined;
}
export function richCallPreview(node: RichNode, values: RichValues): {
  request?: RichCallRequest;
  issue?: RichCallIssue;
} {
  const call = node.props.call;
  if ((node.kind !== "button" && node.kind !== "form") || !record(call)) return {};
  if (typeof call.plugin !== "string" || !PLUGIN_REF.test(call.plugin) ||
    typeof call.tool !== "string" || !TOOL_NAME.test(call.tool))
    return { issue: "callUnavailable" };
  let issue: RichEvaluationIssue | undefined;
  const args = call.args === undefined ? {} : evaluateArgs(call.args, values, 0, (reason) => { issue ??= reason; });
  if (!isObject(args) || JSON.stringify(args).length > 65_536)
    return { issue: issue ?? "sendValueUnavailable" };
  const namespace = typeof call.namespace === "string" && PLUGIN_REF.test(call.namespace) ? call.namespace : undefined;
  return { request: { plugin: call.plugin, ...(namespace ? { namespace } : {}), tool: call.tool, args } };
}

/** Result keys whose call has not returned yet on this device. Nodes that read them
 * wait silently instead of showing "unavailable" before the user has clicked. */
export function richAwaitedResults(document: RichDocument, values: RichValues): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const node of document.nodes.values()) {
    const { result } = richCallOptions(node);
    if (result && values[result] === undefined) keys.add(result);
  }
  return keys;
}
/** `result` and `once` belong to the button, but models also write them inside `call`. */
export function richCallOptions(node: RichNode): { result?: string; once: boolean } {
  const call = node.props.call;
  if (!record(call)) return { once: false };
  const result = typeof node.props.result === "string" ? node.props.result : call.result;
  const once = node.props.once ?? call.once;
  return { ...(typeof result === "string" && ID.test(result) ? { result } : {}), once: once === true };
}
export function richReadsAwaited(node: RichNode, awaited: ReadonlySet<string>): boolean {
  if (!awaited.size) return false;
  const visit = (v: unknown, depth: number): boolean => {
    if (depth > 12) return false;
    if (Array.isArray(v)) return v.some((item) => visit(item, depth + 1));
    if (!record(v)) return false;
    if (typeof v.ref === "string" && awaited.has(v.ref.split(".")[0])) return true;
    return Object.values(v).some((item) => visit(item, depth + 1));
  };
  // A call button may itself read an earlier result (e.g. "Approve" after "Load"); it stays.
  const { call: _call, ...props } = node.props;
  return visit(props, 0);
}

export type RichPluginCallResult = { ok: true; result: unknown } | { ok: false; message: string };
export type RichPluginCaller = (request: RichCallRequest) => Promise<RichPluginCallResult>;
export type RichCallStatus = "idle" | "calling" | "done" | "failed";
/** `resultTooLarge` and `callFailed` are host-localized; plugin messages are shown as written. */
export interface RichCallState { status: RichCallStatus; error?: string; errorCode?: "resultTooLarge" | "callFailed" }

/** Click-only plugin calls. A call never repeats on its own; `once` keeps an accepted
 * submission from being sent again with the same values on this device. */
export class RichCallController {
  private pending = new Set<string>();
  private errors = new Map<string, Omit<RichCallState, "status">>();
  /** Accepted calls whose result could not be kept: still done, never reopened. */
  private oversized = new Set<string>();
  private listeners = new Set<() => void>();
  private snapshots = new Map<string, RichCallState>();
  constructor(private memory: RichInteractionMemory) {}
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    const unsubscribe = this.memory.subscribe(listener);
    return () => { this.listeners.delete(listener); unsubscribe(); };
  };
  private notify() { this.listeners.forEach((listener) => listener()); }
  /** Stable object per state for useSyncExternalStore. */
  state(key: string, request: RichCallRequest | undefined): RichCallState {
    const next: RichCallState = this.pending.has(key)
      ? { status: "calling" }
      : this.errors.has(key)
        ? { status: "failed", ...this.errors.get(key) }
        : request && this.memory.get(key).request === requestDigest(request)
          ? this.oversized.has(key) ? { status: "done", errorCode: "resultTooLarge" } : { status: "done" }
          : { status: "idle" };
    const previous = this.snapshots.get(key);
    if (previous && previous.status === next.status && previous.error === next.error && previous.errorCode === next.errorCode)
      return previous;
    this.snapshots.set(key, next);
    if (this.snapshots.size > 512) this.snapshots.delete(this.snapshots.keys().next().value!);
    return next;
  }
  async call(
    key: string,
    target: { stateKey: string; result?: string; once: boolean },
    request: RichCallRequest,
    caller: RichPluginCaller,
  ): Promise<void> {
    const current = this.state(key, request).status;
    if (current === "calling" || (target.once && current === "done")) return;
    this.pending.add(key);
    this.errors.delete(key);
    this.oversized.delete(key);
    this.notify();
    try {
      await this.memory.load();
      const outcome = await caller(request);
      if (!outcome.ok) {
        this.errors.set(key, outcome.message ? { error: outcome.message } : { errorCode: "callFailed" });
        return;
      }
      // The plugin accepted the call: record that first so a display limit can never
      // reopen the same write for another click.
      this.memory.set(key, { request: requestDigest(request) });
      if (target.result && ID.test(target.result)) {
        const data = richData(outcome.result) ?? {};
        const saved = this.memory.set(target.stateKey, { [target.result]: data });
        if (saved[target.result] !== data) this.oversized.add(key);
      }
      await this.memory.flush();
    } catch {
      this.errors.set(key, { errorCode: "callFailed" });
    } finally {
      if (this.errors.size > 256) this.errors.delete(this.errors.keys().next().value!);
      if (this.oversized.size > 256) this.oversized.delete(this.oversized.keys().next().value!);
      this.pending.delete(key);
      this.notify();
    }
  }
}

export type RichMessageSender = (text: string) => Promise<boolean>;
export type RichSubmissionStatus = "idle" | "sending" | "sent" | "failed";

/** Click receipts live outside model-editable bindings. Pending submissions survive
 * virtualization, and failed sends leave controls untouched for an explicit retry. */
export class RichSubmissionController {
  private pending = new Set<string>();
  private failed = new Set<string>();
  private listeners = new Set<() => void>();
  constructor(private memory: RichInteractionMemory) {}
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    const unsubscribe = this.memory.subscribe(listener);
    return () => { this.listeners.delete(listener); unsubscribe(); };
  };
  private notify() { this.listeners.forEach(listener => listener()); }
  status(key: string, text: string | undefined): RichSubmissionStatus {
    if (this.pending.has(key)) return "sending";
    if (text !== undefined && this.memory.get(key).text === text) return "sent";
    return this.failed.has(key) ? "failed" : "idle";
  }
  async submit(key: string, text: string, send: RichMessageSender): Promise<void> {
    if (["sending", "sent"].includes(this.status(key, text))) return;
    this.pending.add(key);
    this.failed.delete(key);
    this.notify();
    try {
      await this.memory.load();
      if (this.memory.get(key).text === text) return;
      if (!await send(text)) throw new Error("message-not-accepted");
      this.memory.set(key, { text });
      this.memory.flushSync();
      await this.memory.flush();
    } catch {
      this.failed.add(key);
      if (this.failed.size > 256) this.failed.delete(this.failed.values().next().value!);
    } finally {
      this.pending.delete(key);
      this.notify();
    }
  }
}

/** Route media and links through the existing Markdown trust and file-origin path. */
export function richMarkdown(node: RichNode): string | null {
  const text = richString(node, "text");
  const fenced = (language: string) => {
    const fence = "`".repeat(
      Math.max(3, ...[...text.matchAll(/`+/g)].map((m) => m[0].length + 1)),
    );
    return `${fence}${language}\n${text}\n${fence}`;
  };
  if (node.kind === "markdown") return text;
  if (node.kind === "code")
    return fenced(richString(node, "language").replace(/[^\w+-]/g, ""));
  if (node.kind === "diagram") return fenced("mermaid");
  if (node.kind === "math") return `$$\n${text}\n$$`;
  if (["image", "video", "audio"].includes(node.kind)) {
    const src = richString(node, "src").replace(/[\n\r<>]/g, "");
    const alt = richString(node, "alt").replace(/[\[\]\\\n\r]/g, "");
    return src ? `![${alt}](<${src}>)` : "";
  }
  return null;
}

/** View-state cache, keyed by owner/device/message/fragment by each host. Never model context. */
export interface RichStateStorage {
  read(): Promise<string | null>;
  write(serialized: string): Promise<void>;
  writeSync?(serialized: string): void;
}
/** One answer fragment's local state, including plugin results kept for display. */
export const MAX_ENTRY_CHARS = 65536;
/** A call receipt stores this short fingerprint, not the request itself, so a request
 * near the argument limit still records "done" and a `once` button cannot fire again. */
function requestDigest(request: RichCallRequest): string {
  const text = JSON.stringify(request);
  let a = 0x811c9dc5, b = 0x9747b28c ^ text.length;
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193);
    b = Math.imul(b ^ c, 0x5bd1e995);
  }
  return `${text.length}:${(a >>> 0).toString(36)}:${(b >>> 0).toString(36)}`;
}
export class RichInteractionMemory {
  private entries = new Map<string, RichValues>();
  private empty: RichValues = Object.freeze({});
  private listeners = new Set<() => void>();
  private loading?: Promise<void>;
  private timer?: ReturnType<typeof setTimeout>;
  private writes = Promise.resolve();
  constructor(private storage?: RichStateStorage) {}
  get(key: string): RichValues {
    return this.entries.get(key) ?? this.empty;
  }
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  private notify(): void {
    this.listeners.forEach((listener) => listener());
  }
  load(): Promise<void> {
    return (this.loading ??= (async () => {
      if (!this.storage) return;
      try {
        const raw = await this.storage.read();
        if (!raw || raw.length > 524288) return;
        const parsed: unknown = JSON.parse(raw);
        if (
          !record(parsed) ||
          parsed.version !== 1 ||
          !Array.isArray(parsed.entries)
        )
          return;
        const stored = new Map<string, RichValues>();
        for (const pair of parsed.entries.slice(-256)) {
          if (
            !Array.isArray(pair) ||
            typeof pair[0] !== "string" ||
            !record(pair[1])
          )
            continue;
          const values = Object.fromEntries(
            Object.entries(pair[1]).flatMap(([key, v]) => {
              const data = ID.test(key) ? richData(v) : undefined;
              return data === undefined ? [] : [[key, data]];
            }),
          );
          if (JSON.stringify(values).length <= MAX_ENTRY_CHARS)
            stored.set(pair[0], values as Record<string, RichData>);
        }
        // A slow read never overwrites input entered while hydration is pending.
        for (const [key, edited] of this.entries)
          stored.set(key, { ...stored.get(key), ...edited });
        this.entries = stored;
        this.trim();
        this.notify();
      } catch {
        /* View-state recovery must not prevent reading the answer. */
      }
    })());
  }
  set(key: string, patch: RichValues): RichValues {
    const next = { ...this.get(key), ...patch };
    if (Object.keys(next).length > 2048 || JSON.stringify(next).length > MAX_ENTRY_CHARS)
      return this.get(key);
    this.entries.delete(key);
    this.entries.set(key, next);
    this.trim();
    this.notify();
    if (this.storage) {
      clearTimeout(this.timer);
      this.timer = setTimeout(() => {
        void this.flush();
      }, 200);
    }
    return next;
  }
  private serialize(): string {
    return JSON.stringify({ version: 1, entries: [...this.entries] });
  }
  private trim(): void {
    while (this.entries.size > 256 || this.serialize().length > 524288)
      this.entries.delete(this.entries.keys().next().value!);
  }
  flushSync(): void {
    clearTimeout(this.timer);
    try {
      this.storage?.writeSync?.(this.serialize());
    } catch {
      /* Storage unavailable: keep in-memory values. */
    }
  }
  async flush(): Promise<void> {
    clearTimeout(this.timer);
    await this.load();
    const serialized = this.serialize();
    this.writes = this.writes
      .then(() => this.storage?.write(serialized))
      .then(() => undefined)
      .catch(() => undefined);
    return this.writes;
  }
  clear(): void {
    this.entries.clear();
    this.notify();
  }
}

/** Shared plot coordinates keep native and desktop charts aligned with the same data. */
export function richLinePlot(
  data: { label: string; value: number }[],
  width: number,
  options: Record<string, unknown> = {},
) {
  const number = (key: string, fallback: number) =>
    typeof options[key] === "number" && Number.isFinite(options[key])
      ? (options[key] as number)
      : fallback;
  const w = Math.max(180, width),
    height = Math.max(80, number("height", 220));
  const top = Math.max(0, number("top", 28)),
    bottom = height - Math.max(0, number("bottom", 28));
  let min = Math.min(...data.map((item) => item.value)),
    max = Math.max(...data.map((item) => item.value));
  if (!data.length) {
    min = 0;
    max = 1;
  }
  if (options.includeZero === true) {
    min = Math.min(0, min);
    max = Math.max(0, max);
  }
  const pad = (max - min || Math.abs(max) * 0.05 || 1) * 0.1;
  min = number("yMin", min - pad);
  max = number("yMax", max + pad);
  if (max <= min) max = min + 1;
  const scale = Math.max(Math.abs(min), Math.abs(max), 1),
    span = max / scale - min / scale;
  const y = (v: number) =>
    bottom - ((v / scale - min / scale) / span) * (bottom - top);
  const tickCount = Math.max(2, Math.min(50, Math.round(number("ticks", 4))));
  const tickStep = (max - min) / (tickCount - 1);
  const decimals = Math.max(
    0,
    Math.min(12, number("decimals", Math.ceil(-Math.log10(tickStep)) + 1)),
  );
  const ticks = Array.from({ length: tickCount }, (_, i) => {
    const value = min + tickStep * i;
    return {
      value,
      y: y(value),
      label: Number(value.toFixed(decimals)).toLocaleString(undefined, {
        maximumFractionDigits: decimals,
      }),
    };
  });
  const left = Math.max(
    0,
    number(
      "left",
      Math.max(...ticks.map((tick) => tick.label.length * 7)) + 12,
    ),
  );
  const right = Math.max(0, number("right", 20));
  const pointSpace = (w - left - right) / Math.max(1, data.length);
  const longest = Math.max(1, ...data.map((item) => String(item.value).length));
  const labelWidth = Math.max(
    1,
    ...data.map((item) =>
      Array.from(item.label).reduce(
        (n, c) => n + (c.charCodeAt(0) > 255 ? 12 : 7),
        0,
      ),
    ),
  );
  const labelStep = Math.max(
    1,
    Math.ceil((labelWidth + 12) / Math.max(1, pointSpace)),
  );
  return {
    width: w,
    height,
    labelY: height - 6,
    labels: data.flatMap((item, i) =>
      options.showLabels === false || i % labelStep !== 0
        ? []
        : [{ label: item.label, x: left + (i + 0.5) * pointSpace }],
    ),
    left,
    right,
    min,
    max,
    ticks,
    points: data.map((item, i) => ({
      ...item,
      x: left + (i + 0.5) * pointSpace,
      y: y(item.value),
    })),
    showValues:
      typeof options.showValues === "boolean"
        ? options.showValues
        : longest * 8 + 16 <= pointSpace,
  };
}
export function richRange(
  node: RichNode,
  current: unknown,
): { min: number; max: number; step: number; value: number } {
  const min = richNumber(node, "min", 0),
    max = Math.max(min + 1, richNumber(node, "max", 100));
  const step = Math.max(Number.EPSILON, richNumber(node, "step", 1));
  const n = Number(current);
  return {
    min,
    max,
    step,
    value: Math.min(max, Math.max(min, Number.isFinite(n) ? n : min)),
  };
}

const STEP_MARK: Record<RichStepStatus, string> = { done: "✓", current: "●", pending: "○", failed: "✕" };
/** Markdown table for channels without components; editable tables show their current rows. */
export function richTableMarkdown(node: RichNode, values: RichValues): string {
  const columns = richTableColumns(node);
  const rows = richTableRows(node, values).filter(isObject);
  if (!columns.length) return richString(node, "label");
  const cell = (v: RichData | undefined) => richDisplay(v).replace(/\|/g, "\\|").replace(/\n/g, " ");
  return [
    richString(node, "label"),
    [`| ${columns.map((c) => cell(c.label)).join(" | ")} |`,
      `| ${columns.map(() => "---").join(" | ")} |`,
      ...rows.map((row) => `| ${columns.map((c) => {
        const url = c.link ? richSafeUrl(row[c.link]) : undefined;
        return url ? `[${cell(row[c.key]) || url}](${url})` : cell(row[c.key]);
      }).join(" | ")} |`)].join("\n"),
  ].filter(Boolean).join("\n\n");
}

function trimMarkdownBoundaryLines(source: string): string {
  let start = 0;
  let end = source.length;
  for (let cursor = start; cursor < end;) {
    while (source[cursor] === " " || source[cursor] === "\t") cursor++;
    if (source[cursor] === "\r" && source[cursor + 1] === "\n") cursor++;
    if (source[cursor] !== "\n") break;
    start = ++cursor;
  }
  for (let cursor = end; cursor > start;) {
    while (cursor > start && (source[cursor - 1] === " " || source[cursor - 1] === "\t")) cursor--;
    if (cursor === start || source[cursor - 1] !== "\n") break;
    cursor--;
    if (source[cursor - 1] === "\r") cursor--;
    end = cursor;
  }
  return source.slice(start, end);
}

/** Readable copy/export for channels without a component renderer. */
export function richAnswerText(source: string): string {
  const parts = splitRichAnswer(source);
  if (!parts.some((part) => part.kind === "rich")) return source;
  const rendered: string[] = [];
  for (const part of parts) {
    if (part.kind === "markdown") {
      const trimmed = trimMarkdownBoundaryLines(part.source);
      if (trimmed.trim()) rendered.push(trimmed);
      continue;
    }
    const doc = new RichAnswerStream().update(part.source, true);
    const rootValues = richResolvedValues(doc, { [RICH_WIDTH]: RICH_TEXT_WIDTH });
    const awaited = richAwaitedResults(doc, rootValues);
    const visit = (id: string, values: RichValues = rootValues): string => {
      const found = doc.nodes.get(id);
      if (!found) return "";
      const node = richLaidOut(found, values);
      if (richHidden(node)) return "";
      if (richReadsAwaited(node, awaited)) return "";
      if (node.kind === "repeat") {
        const { items, as } = richRepeat(node, values);
        const body = items.length
          ? items.map((item, index) =>
              node.children
                .map((child) => visit(child, richRepeatScope(values, as, item, index, items.length)))
                .filter(Boolean)
                .join("\n"),
            )
          : [richString(node, "empty")];
        return [richString(node, "label"), ...body].filter(Boolean).join("\n\n");
      }
      if (node.kind === "annotate")
        return [
          richString(node, "label", richString(node, "alt")),
          ...richMarks(values[richString(node, "bind", node.id)]).map(
            (m) => `${m.id}${m.note ? ` ${m.note}` : ""}`,
          ),
        ]
          .filter(Boolean)
          .join("\n");
      if (node.kind === "button") {
        const url = richOpenTarget(node, values);
        return url ? `[${richString(node, "label", richString(node, "text")) || url}](${url})` : "";
      }
      if (node.kind === "image" || node.kind === "video" || node.kind === "audio") {
        const src = richMediaSource(node, values);
        const safeSrc = src ? src.replace(/[\n\r<>]/g, "") : "";
        const alt = richString(node, "alt", richString(node, "label")).replace(/[\[\]\\\n\r]/g, "");
        const caption = richString(node, "caption");
        let media = alt;
        if (node.kind === "image" && safeSrc) {
          media = `![${alt}](<${safeSrc}>)`;
        } else if (/^https?:\/\//i.test(safeSrc)) {
          const webUrl = richSafeUrl(safeSrc);
          if (webUrl) {
            const destination = /[()]/.test(webUrl) ? `<${webUrl}>` : webUrl;
            media = `[${alt || webUrl}](${destination})`;
          }
        }
        return [media, caption].filter(Boolean).join("\n");
      }
      const md = richMarkdown(node);
      if (md !== null)
        return (
          md +
          (richString(node, "caption")
            ? `\n${richString(node, "caption")}`
            : "")
        );
      if (CONTAINER_KINDS.includes(node.kind) || node.children.length)
        return [richString(node, "label"), ...node.children.map((child) => visit(child, values))]
          .filter(Boolean)
          .join("\n\n");
      if (node.kind === "svg")
        return [richString(node, "label", richString(node, "alt")), richString(node, "caption")]
          .filter(Boolean)
          .join("\n");
      if (node.kind === "heading") {
        const headingText = richLabel(node, values);
        if (!headingText.trim()) return "";
        const rawLevel = node.props.level;
        const level =
          typeof rawLevel === "number" && Number.isInteger(rawLevel) && rawLevel >= 1 && rawLevel <= 6
            ? rawLevel
            : 3;
        return `${"#".repeat(level)} ${headingText}`;
      }
      if (node.kind === "icon")
        return [richString(node, "label"), richString(node, "text")]
          .filter(Boolean)
          .join("\n");
      if (node.kind === "text") return richLabel(node, values);
      if (node.kind === "divider") return "---";
      if (node.kind === "stat") {
        const label = richString(node, "label");
        const val = richLabel(node, values);
        return label ? `${label}: ${val}` : val;
      }
      if (node.kind === "chart")
        return [
          richString(node, "label"),
          ...richChart(node, values).map(
            (item) => `${item.label}: ${item.value}`,
          ),
        ]
          .filter(Boolean)
          .join("\n");
      if (node.kind === "table") return richTableMarkdown(node, values);
      if (node.kind === "steps")
        return [
          richString(node, "label"),
          ...richSteps(node, values).map(
            (step) =>
              `${STEP_MARK[step.status]} ${step.label}${step.detail ? ` · ${step.detail}` : ""}`,
          ),
        ]
          .filter(Boolean)
          .join("\n");
      if (node.kind === "badge") {
        const label = richString(node, "label");
        const hasVal = node.props.value !== undefined || node.props.text !== undefined;
        const val = hasVal ? richLabel(node, values) : "";
        if (!val) return label;
        return label && label !== val ? `${label}: ${val}` : val;
      }
      const current = values[richString(node, "bind", node.id)];
      if (node.kind === "check") {
        const label = richString(node, "label", richString(node, "text"));
        return `${current ? "☑" : "☐"}${label ? ` ${label}` : ""}`;
      }
      if (node.kind === "select") {
        const label = richString(node, "label");
        const options = richOptions(node);
        const selected =
          current === undefined ? undefined : options.find((opt) => opt.value === String(current));
        const display = selected ? selected.label : current !== undefined ? richDisplay(current) : "";
        if (!display) return label;
        return label ? `${label}: ${display}` : display;
      }
      if (node.kind === "range") {
        const label = richString(node, "label");
        if (current === undefined) return label;
        const display = `${richString(node, "prefix")}${richDisplay(current)}${richString(node, "suffix")}`;
        return label ? `${label}: ${display}` : display;
      }
      const label = richString(node, "label");
      const display = current === undefined ? "" : richDisplay(current);
      if (!display) return label;
      return label ? `${label}: ${display}` : display;
    };
    const projected = doc.roots.map((id) => visit(id)).filter(Boolean).join("\n\n");
    if (projected.trim()) rendered.push(projected);
  }
  return rendered.join("\n\n");
}
/** Collapse redundant operations into a complete replayable tree for bounded history frames. */
export function compactRichAnswer(source: string): string {
  return splitRichAnswer(source)
    .map((part) => {
      if (part.kind === "markdown") return part.source;
      const doc = new RichAnswerStream().update(part.source, true);
      const events: string[] = [];
      const visit = (id: string, parent?: string) => {
        const node = doc.nodes.get(id);
        if (!node) return;
        events.push(
          JSON.stringify({
            version: 1,
            seq: events.length + 1,
            op: "create",
            id,
            kind: node.kind,
            ...(parent ? { parent } : {}),
            props: node.props,
          }),
        );
        node.children.forEach((child) => visit(child, id));
      };
      doc.roots.forEach((id) => visit(id));
      return "```cindy-ui\n" + events.join("\n") + "\n```\n";
    })
    .join("");
}

export function richMediaSource(node: RichNode, values?: RichValues): string | null {
  const raw = record(node.props.src) && values ? richEvaluate(node.props.src, values) : node.props.src;
  const src = (typeof raw === "string" ? raw : "").trim();
  if (!src || /[\r\n]/.test(src)) return null;
  const allowed = /^(https?|file|xdt-(?:file|image|video|audio)|cindy-(?:remote-)?media):\/\//i.exec(src);
  if (
    /^[a-zA-Z][\w+.-]*:/.test(src) &&
    !/^[a-zA-Z]:[\\/]/.test(src) &&
    !allowed
  )
    return null;
  return allowed
    ? allowed[1].toLowerCase() + src.slice(allowed[1].length)
    : src;
}

/** Sources actually rendered by component blocks, excluding code examples and
 * removed/replaced nodes. Used to suppress duplicate tool-result previews. */
export function richAnswerMediaSources(source: string): ReadonlySet<string> {
  const urls = new Set<string>();
  for (const part of splitRichAnswer(source)) {
    if (part.kind !== 'rich') continue;
    const doc = new RichAnswerStream().update(part.source, true);
    for (const node of doc.nodes.values()) {
      if (node.kind !== 'image' && node.kind !== 'video' && node.kind !== 'audio') continue;
      const url = richMediaSource(node);
      if (url) urls.add(url);
    }
  }
  return urls;
}
