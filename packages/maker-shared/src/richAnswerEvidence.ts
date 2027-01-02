import type { RichNode } from "./richAnswer";

const MAX_EVIDENCE_ENTRIES = 100;

export function richEvidenceEntries(node: RichNode): Record<string, string>[] {
  const items = Array.isArray(node.props.items) ? node.props.items.slice(0, MAX_EVIDENCE_ENTRIES) : [];
  const entries = new Map<string, Record<string, string>>();
  for (const item of items) {
    if (!item || typeof item !== "object" || typeof item.id !== "string" || !item.id || entries.has(item.id)
      || typeof item.label !== "string" || !item.label) continue;
    const entry: Record<string, string> = { id: item.id, label: item.label };
    for (const key of ["status", "statusLabel", "expected", "actual", "expectedSrc", "actualSrc", "url"]) {
      entry[key] = typeof item[key] === "string" ? item[key] : "";
    }
    entry.statusTone = entry.status === "failed" ? "danger" : entry.status === "passed" ? "success" : "secondary";
    entries.set(entry.id, entry);
  }
  return [...entries.values()];
}

/** Projects the browser onto existing controls, media resolution and per-message view state. */
export function projectRichEvidence(node: RichNode): RichNode[] {
  const all = richEvidenceEntries(node);
  const strings = (key: string, fallback: string) => typeof node.props[key] === "string" && node.props[key] ? String(node.props[key]) : fallback;
  const failed = all.filter(entry => entry.status === "failed");
  const id = (name: string) => `$evidence:${node.id}:${name}`;
  const ref = (name: string) => ({ ref: id(name) });
  const field = (name: string) => ({ ref: `entry.${name}` });
  const eq = (left: unknown, right: unknown) => ({ op: "eq", args: [left, right] });
  const onlyFailed = ref("onlyFailed");
  const add = (name: string, kind: RichNode["kind"], props: RichNode["props"], children: string[] = []): RichNode =>
    ({ id: id(name), kind, props, children: children.map(id) });
  const options = (rows: typeof all) => rows.map(entry => ({ label: entry.label, value: entry.id }));
  const selection = (rows: typeof all, picker: string) => {
    const selected = { op: "filter", args: [rows, "id", ref(picker)] };
    return { op: "if", args: [{ op: "len", args: [selected] }, selected, rows.slice(0, 1)] };
  };

  const expectedLabel = strings("expectedLabel", "Expected");
  const actualLabel = strings("actualLabel", "Actual");
  const emptyLabel = strings("emptyLabel", "No matching evidence.");
  const active = { op: "if", args: [onlyFailed, selection(failed, "failed"), selection(all, "all")] };
  const side = (name: "expected" | "actual", label: string) => [
    add(name, "stack", { style: { gap: 6 } }, [`${name}Label`, `${name}Text`, `${name}Image`]),
    add(`${name}Label`, "text", { text: label, style: { fontWeight: 600 } }),
    add(`${name}Text`, "text", { text: field(name), hidden: eq(field(name), "") }),
    add(`${name}Image`, "image", { src: field(`${name}Src`), alt: label, expand: true, hidden: eq(field(`${name}Src`), "") }),
  ];

  return [
    { id: node.id, kind: "stack", props: { hidden: node.props.hidden, style: node.props.style },
      children: ["onlyFailed", "all", "failed", "entry"].map(id) },
    add("onlyFailed", "check", { label: strings("filterLabel", "Only failures"), default: false, hidden: !all.length }),
    add("all", "select", { label: strings("label", "Evidence"), options: options(all), default: all[0]?.id ?? "", hidden: all.length ? onlyFailed : true }),
    add("failed", "select", { label: strings("label", "Evidence"), options: options(failed), default: failed[0]?.id ?? "", hidden: failed.length ? eq(onlyFailed, false) : true }),
    add("entry", "repeat", { items: active, as: "entry", label: strings("detailLabel", "Result"), empty: emptyLabel }, ["status", "comparison", "source"]),
    add("status", "badge", { value: field("statusLabel"), hidden: eq(field("statusLabel"), ""), style: { color: field("statusTone") } }),
    add("comparison", "row", { columns: 2 }, ["expected", "actual"]),
    ...side("expected", expectedLabel),
    ...side("actual", actualLabel),
    add("source", "button", { label: strings("sourceLabel", "Open original"), open: field("url"), hidden: eq(field("url"), "") }),
  ];
}
