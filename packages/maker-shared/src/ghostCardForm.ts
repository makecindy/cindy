import { parse, parseFragment, serialize, type DefaultTreeAdapterTypes } from 'parse5';

export interface GhostCardFormField {
  name: string;
  label: string;
  value: string;
  multiline?: boolean;
  row?: string;
  collapsed?: boolean;
  kind?: "recipients" | "mail-html" | "mail-attachments" | "hidden";
}
export const GHOST_CARD_FORM_MAX_VALUE = 16000;
export const MAIL_HTML_MAX_VALUE = 64000;
export const MAIL_CARD_MAX_BYTES = 1024 * 1024;
export function ghostCardFieldMaxValue(name: string): number {
  return name === 'bodyHtml' || name === 'quoteHtml' ? MAIL_HTML_MAX_VALUE : GHOST_CARD_FORM_MAX_VALUE;
}
export interface MailAttachmentItem { key: string; filename: string; bytes?: number; contentId?: string; mimeType?: string; previewUrl?: string }
export function parseMailAttachmentItems(value: string): MailAttachmentItem[] | null {
  try {
    const items = JSON.parse(value);
    if (!Array.isArray(items) || items.length > 100 || items.some(i => !i || typeof i.key !== 'string' || !i.key || i.key.length > 256 || typeof i.filename !== 'string' || i.filename.length > 1024 ||
      (i.bytes !== undefined && (!Number.isSafeInteger(i.bytes) || i.bytes < 0)) || (i.contentId !== undefined && (typeof i.contentId !== 'string' || i.contentId.length > 256))) || new Set(items.map(i => i.key)).size !== items.length) return null;
    return items.map(i => ({ key: i.key, filename: i.filename, ...(i.bytes !== undefined ? { bytes: i.bytes } : {}), ...(i.contentId ? { contentId: i.contentId } : {}),
      ...(typeof i.mimeType === 'string' && /^[\w.+-]+\/[\w.+-]+$/.test(i.mimeType) ? { mimeType: i.mimeType } : {}),
      ...(typeof i.previewUrl === 'string' && /^cindy-media:\/\/blobs\/[a-f0-9]{64}\.(png|jpg|jpeg|gif|webp)$/.test(i.previewUrl) ? { previewUrl: i.previewUrl } : {}) }));
  } catch { return null; }
}
function usedMailImageCids(values: Record<string, string>): Set<string> {
  const used = new Set<string>();
  const walk = (node: DefaultTreeAdapterTypes.Node) => {
    if ('tagName' in node) {
      if (['head', 'script', 'style', 'template', 'noscript', 'svg', 'math', 'iframe', 'object', 'textarea', 'select'].includes(node.tagName)) return;
      if (node.tagName === 'img') {
        const src = node.attrs.find(attr => attr.name === 'src')?.value;
        if (src?.startsWith('cid:')) used.add(src.slice(4));
      }
    }
    if ('childNodes' in node) for (const child of node.childNodes) walk(child);
  };
  for (const name of ['bodyHtml', 'quoteHtml']) if (values[name]) walk(parse(values[name]));
  return used;
}
export function visibleMailAttachments(values: Record<string, string>, field = 'attachmentItems'): MailAttachmentItem[] {
  const files = parseMailAttachmentItems(values[field]) || [];
  if (!files.some(file => file.contentId)) return files;
  const used = usedMailImageCids(values);
  return files.filter(file => !file.contentId || !used.has(file.contentId.replace(/^<|>$/g, '')));
}
export function removeMailAttachment(values: Record<string, string>, field: string, key: string): Record<string, string> {
  const files = parseMailAttachmentItems(values[field]) || [];
  const file = files.find(f => f.key === key);
  const next = { ...values, [field]: JSON.stringify(files.filter(f => f.key !== key)) };
  const cid = file?.contentId?.replace(/^<|>$/g, '');
  if (cid) for (const name of ['bodyHtml', 'quoteHtml']) if (next[name]) {
    next[name] = next[name].replace(/<img\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi, tag => {
      const src = /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
      return src && (src[1] ?? src[2] ?? src[3]) === 'cid:' + cid ? '' : tag;
    });
  }
  return next;
}
export function canInsertMailImage(values: Record<string, string>, file: MailAttachmentItem): boolean {
  if (typeof values.bodyHtml !== 'string' || !/^image\/(png|jpeg|gif|webp)$/i.test(file.mimeType || '')) return false;
  const cid = file.contentId?.replace(/^<|>$/g, '');
  return !cid || !usedMailImageCids(values).has(cid);
}
export function insertMailImage(values: Record<string, string>, field: string, key: string): Record<string, string> {
  const files = parseMailAttachmentItems(values[field]) || [];
  const file = files.find(f => f.key === key);
  if (!file || !canInsertMailImage(values, file)) return values;
  let cid = file.contentId?.replace(/^<|>$/g, '');
  if (!cid) {
    let n = 1;
    const used = new Set(files.map(f => f.contentId?.replace(/^<|>$/g, '')));
    do { cid = `image-${n++}@cindy.local`; } while (used.has(cid));
  }
  if (!/^[\w.+@-]{1,256}$/.test(cid)) return values;
  const alt = file.filename.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const image = `<p><img src="cid:${cid}" alt="${alt}" style="max-width:100%;height:auto"></p>`;
  const html = values.bodyHtml;
  const end = /<\/body\s*>/i.exec(html);
  const bodyHtml = end ? html.slice(0, end.index) + image + html.slice(end.index) : html + image;
  const attachmentItems = JSON.stringify(files.map(f => f.key === key ? { ...f, contentId: cid } : f));
  if (bodyHtml.length > MAIL_HTML_MAX_VALUE || attachmentItems.length > GHOST_CARD_FORM_MAX_VALUE) return values;
  return { ...values, bodyHtml, [field]: attachmentItems };
}
export function mailPreviewImages(values: Record<string, string>, images: { cid: string; url: string }[] = []): { cid: string; url: string }[] {
  const result = new Map(images.map(i => [i.cid, i.url]));
  for (const file of parseMailAttachmentItems(values.attachmentItems || '[]') || []) {
    if (file.contentId && file.previewUrl) result.set(file.contentId.replace(/^<|>$/g, ''), file.previewUrl);
  }
  return [...result].map(([cid, url]) => ({ cid, url }));
}
export interface MailCardData {
  accountId: string;
  draftId: string;
  key: string;
  from: string;
  fields: GhostCardFormField[];
  baseValues?: Record<string, string>;
  attachments: string[];
  images?: { cid: string; url: string }[];
  state: 'draft' | 'syncing' | 'sending' | 'sent' | 'error' | 'unconfirmed' | 'deleting' | 'deleted';
  status: string;
  sendLabel: string;
  sendingLabel?: string;
  fromLabel: string;
  continueLabel?: string;
  deleteLabel?: string;
  addQuoteLabel?: string;
  cancelLabel?: string;
  supersededBy?: string;
  pendingSend?: { deadline: number; label: string; cancelLabel: string; sendNowLabel: string };
}
export function parseMailCard(value: unknown): MailCardData | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const p = value as Record<string, unknown>;
  const fields = parseGhostCardForm(p.fields);
  if (!fields || !['to', 'cc', 'bcc', 'subject', 'body'].every(n => fields.some(f => f.name === n))) return null;
  const baseValues = p.baseValues === undefined ? undefined : parseGhostCardFormValues(p.baseValues);
  if (baseValues === null || (baseValues && (!['to', 'cc', 'bcc', 'subject', 'body'].every(n => n in baseValues) ||
      (baseValues.attachmentItems !== undefined && !parseMailAttachmentItems(baseValues.attachmentItems))))) return null;
  for (const k of ['accountId', 'draftId', 'key', 'from', 'status', 'sendLabel', 'fromLabel']) {
    if (typeof p[k] !== 'string' || (p[k] as string).length > 2048) return null;
  }
  if (!p.accountId || !p.draftId || !/^[a-f0-9-]{36}$/.test(p.key as string) ||
      !['draft', 'syncing', 'sending', 'sent', 'error', 'unconfirmed', 'deleting', 'deleted'].includes(p.state as string) ||
      !Array.isArray(p.attachments) || p.attachments.length > 100 ||
      p.attachments.some(a => typeof a !== 'string' || a.length > 1024) ||
      (p.continueLabel !== undefined && (typeof p.continueLabel !== 'string' || p.continueLabel.length > 128)) ||
      (p.addQuoteLabel !== undefined && (typeof p.addQuoteLabel !== 'string' || p.addQuoteLabel.length > 128)) ||
      (p.deleteLabel !== undefined && (typeof p.deleteLabel !== 'string' || p.deleteLabel.length > 128)) ||
      (p.sendingLabel !== undefined && (typeof p.sendingLabel !== 'string' || p.sendingLabel.length > 128)) ||
      (p.supersededBy !== undefined && (typeof p.supersededBy !== 'string' || p.supersededBy.length > 128))) return null;
  const pending = p.pendingSend as MailCardData['pendingSend'];
  const images = p.images as MailCardData['images'];
  if (images !== undefined && (!Array.isArray(images) || images.length > 100 || images.some(i => !i || typeof i.cid !== 'string' || i.cid.length > 256 || typeof i.url !== 'string' || !/^cindy-media:\/\/blobs\/[a-f0-9]{64}\.(png|jpg|jpeg|gif|webp)$/.test(i.url)))) return null;
  if (pending !== undefined && (!pending || p.state !== 'sending' ||
      !Number.isSafeInteger(pending.deadline) || pending.deadline <= 0 ||
      [pending.label, pending.cancelLabel, pending.sendNowLabel].some(v => typeof v !== 'string' || !v || v.length > 128))) return null;
  if (p.cancelLabel !== undefined && (p.state !== 'sending' || pending !== undefined ||
      typeof p.cancelLabel !== 'string' || !p.cancelLabel || p.cancelLabel.length > 128)) return null;
  return { accountId: p.accountId as string, draftId: p.draftId as string, key: p.key as string,
    from: p.from as string, fields, attachments: p.attachments as string[], state: p.state as MailCardData['state'],
    ...(baseValues ? { baseValues } : {}),
    status: p.status as string, sendLabel: p.sendLabel as string, fromLabel: p.fromLabel as string,
    ...(images ? { images: images.map(i => ({ cid: i.cid, url: i.url })) } : {}),
    ...(p.continueLabel ? { continueLabel: p.continueLabel as string } : {}),
    ...(p.addQuoteLabel ? { addQuoteLabel: p.addQuoteLabel as string } : {}),
    ...(p.deleteLabel ? { deleteLabel: p.deleteLabel as string } : {}),
    ...(p.sendingLabel ? { sendingLabel: p.sendingLabel as string } : {}),
    ...(p.cancelLabel ? { cancelLabel: p.cancelLabel as string } : {}),
    ...(pending ? { pendingSend: { deadline: pending.deadline, label: pending.label, cancelLabel: pending.cancelLabel, sendNowLabel: pending.sendNowLabel } } : {}),
    ...(p.supersededBy ? { supersededBy: p.supersededBy as string } : {}) };
}
export function mailCardStatus(mail: MailCardData, now = Date.now()): string {
  return mail.pendingSend
    ? mail.pendingSend.label.replace('{seconds}', String(Math.max(0, Math.ceil((mail.pendingSend.deadline - now) / 1000))))
    : mail.status;
}
export function mailSendRemainingFraction(mail: MailCardData, now = Date.now()): number {
  return mail.pendingSend ? Math.max(0, Math.min(1, (mail.pendingSend.deadline - now) / 10000)) : 0;
}
export function readMailCard(html: string): MailCardData | null {
  const value = /<div\b[^>]*\sdata-cindy-mail="([^"]*)"/.exec(html)?.[1];
  if (!value) return null;
  try { return parseMailCard(JSON.parse(value.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&'))); }
  catch { return null; }
}
const SUPERSEDED_MARKER = /^<div data-cindy-superseded-by="([A-Za-z0-9_:.-]{1,128})" hidden><\/div>/;
export function markGhostCardSuperseded(html: string, by: string): string {
  return `<div data-cindy-superseded-by="${by}" hidden></div>${html}`;
}
export function readGhostCardSupersededBy(html: string): string | undefined {
  return SUPERSEDED_MARKER.exec(html)?.[1] ?? readMailCard(html)?.supersededBy;
}
export function isLegacyMailCard(html: string): boolean {
  return !readMailCard(html) && !!readGhostCardFormChange(html)?.startsWith('mail:change:');
}
export const GHOST_CARD_CONTEXTUAL_ACTION_ATTRS = [
  'data-ghost-prompt', 'data-ghost-submit', 'data-ghost-model-select', 'data-ghost-session-link',
  'data-ghost-toggle', 'data-ghost-disclosure', 'data-ghost-pr-merge-ready',
] as const;
export function canOfferGhostCardTaskShortcut(html: string): boolean {
  return html.includes('data-ghost-task-shortcut="') &&
    !readGhostCardForm(html) && !readMailCard(html) && !isLegacyMailCard(html) &&
    !readGhostCardSupersededBy(html) && !html.includes('data-ghost-pr-open-only=');
}
const NAME = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;
export function mergeGhostCardFormValues(
  local: Record<string, string>,
  base: Record<string, string>,
  next: Record<string, string>,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(next).map(([name, value]) => [
      name,
      local[name] === base[name] ? value : (local[name] ?? value),
    ]),
  );
}
interface TrackedFormDelivery {
  settled: Promise<boolean>;
  isRetired?: () => boolean;
}
const deliveries = new Map<string, Map<string, TrackedFormDelivery>>();
export function trackGhostCardFormDelivery(
  scope: string,
  key: string,
  delivery: Promise<boolean>,
  isRetired?: () => boolean,
): void {
  let entries = deliveries.get(scope);
  if (!entries) deliveries.set(scope, (entries = new Map()));
  const settled = delivery.catch(() => false);
  entries.set(key, { settled, isRetired });
  void settled.then((ok) => {
    if (ok && entries!.get(key)?.settled === settled) entries!.delete(key);
    if (!entries!.size && deliveries.get(scope) === entries) deliveries.delete(scope);
  });
}
export function releaseGhostCardFormDelivery(
  scope: string,
  key: string,
  expected?: Promise<boolean>,
): void {
  const entries = deliveries.get(scope);
  const delivery = entries?.get(key)?.settled;
  if (!delivery || (expected && delivery !== expected)) return;
  if (expected) {
    entries!.delete(key);
    if (!entries!.size && deliveries.get(scope) === entries) deliveries.delete(scope);
    return;
  }
  void delivery.then(() => {
    if (entries!.get(key)?.settled === delivery) entries!.delete(key);
    if (!entries!.size && deliveries.get(scope) === entries) deliveries.delete(scope);
  });
}
export function pendingGhostCardFormDelivery(
  scope: string,
  excludeKey?: string,
): Promise<boolean> | undefined {
  const retired = new Set([...(deliveries.get(scope)?.values() ?? [])].filter((entry) => entry.isRetired?.()));
  return waitForFormDeliveries(scope, excludeKey, retired);
}
function waitForFormDeliveries(
  scope: string,
  excludeKey: string | undefined,
  retired: ReadonlySet<TrackedFormDelivery>,
): Promise<boolean> | undefined {
  const entries = deliveries.get(scope);
  if (!entries?.size) return undefined;
  const snapshot = [...entries].filter(([key]) => !excludeKey || key !== excludeKey);
  if (!snapshot.length) return undefined;
  return Promise.all(snapshot.map(([, entry]) => entry.settled)).then(async (results) => {
    for (const [key, entry] of snapshot) if (retired.has(entry) && entries.get(key) === entry) entries.delete(key);
    if (!entries.size && deliveries.get(scope) === entries) deliveries.delete(scope);
    if (results.some((ok, index) => !ok && !retired.has(snapshot[index][1]))) return false;
    return (await waitForFormDeliveries(scope, excludeKey, retired)) ?? true;
  });
}
export function parseGhostCardForm(
  value: unknown,
): GhostCardFormField[] | null {
  let fields = value;
  if (typeof fields === "string") {
    if (fields.length > 200000) return null;
    try {
      fields = JSON.parse(fields);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(fields) || !fields.length || fields.length > 16)
    return null;
  const names = new Set<string>();
  const result: GhostCardFormField[] = [];
  for (const item of fields) {
    if (
      !item ||
      typeof item !== "object" ||
      typeof item.name !== "string" ||
      !NAME.test(item.name) ||
      ["__proto__", "constructor", "prototype"].includes(item.name) ||
      names.has(item.name) ||
      typeof item.label !== "string" ||
      !item.label ||
      item.label.length > 128 ||
      typeof item.value !== "string" ||
      item.value.length > ghostCardFieldMaxValue(item.name) ||
      (item.multiline !== undefined && typeof item.multiline !== "boolean") ||
      (item.collapsed !== undefined && typeof item.collapsed !== "boolean") ||
      (item.row !== undefined &&
        (typeof item.row !== "string" || !NAME.test(item.row)))
    )
      return null;
    names.add(item.name);
    if (item.kind === 'mail-attachments' && !parseMailAttachmentItems(item.value)) return null;
    result.push({
      name: item.name,
      label: item.label,
      value: item.value,
      ...(item.multiline ? { multiline: true } : {}),
      ...(item.row ? { row: item.row } : {}),
      ...(item.collapsed ? { collapsed: true } : {}),
      ...(['recipients', 'mail-html', 'mail-attachments', 'hidden'].includes(item.kind) ? { kind: item.kind as GhostCardFormField['kind'] } : {}),
    });
  }
  return result;
}

type CardRecipient = { address: string; label: string; unresolved?: boolean };

function summarizeRecipient(raw: string, syntax: string, invalid: boolean): CardRecipient {
  const address = raw.trim();
  const original = { address, label: address, unresolved: true };
  if (invalid) return original;
  const open = syntax.indexOf("<"), close = syntax.indexOf(">");
  const angled = open >= 0;
  if (angled && (close < open || syntax.slice(close + 1).trim())) return original;
  const mailbox = angled ? raw.slice(open + 1, close).trim() : syntax.trim();
  if (!/^[^\s@<>(),;:"\\\u200c\u200d\ufffd＠﹫]+@[^\s@<>(),;:"\\\u200c\u200d\ufffd＠﹫]+$/.test(mailbox))
    return original;
  if (!angled) return { address, label: mailbox };

  const name = raw.slice(0, open).trim()
    .replace(/^"(.*)"$/, "$1")
    .replace(/\\(["\\])/g, "$1");
  const sameAddress = /^[\x21-\x7e]+$/.test(name + mailbox) &&
    name.toLowerCase() === mailbox.toLowerCase();
  const showMailbox = /[@＠﹫]/.test(name + raw.slice(close + 1)) && !sameAddress;
  return { address, label: showMailbox ? mailbox : name || address };
}

export function ghostCardRecipients(value: string): CardRecipient[] {
  const entries: CardRecipient[] = [];
  let start = 0, syntax = "", quoted = false, escaped = false,
    angle = 0, comment = 0, invalid = false;
  const finish = (end: number) => {
    const raw = header.slice(start, end);
    if (raw.trim()) entries.push(summarizeRecipient(raw, syntax, invalid || quoted || comment > 0 || angle > 0));
    start = end + 1;
    syntax = "";
    invalid = false;
  };
  const header = value.replace(/[\r\n\t]/g, " ")
    .replace(/[\x00-\x1f\x7f-\x9f\u00ad\u061c\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g, "\ufffd");
  for (let i = 0; i < header.length; i++) {
    const char = header[i];
    if (escaped) {
      escaped = false;
      syntax += comment ? " " : '"';
      continue;
    }
    if (char === "\\" && (quoted || comment)) escaped = true;
    if (char === '"' && !comment) quoted = !quoted;
    if (quoted) {
      syntax += '"';
      continue;
    }
    if (char === "(") comment++;
    if (comment) {
      if (char === ")") comment--;
      syntax += " ";
      continue;
    }
    if (char === ")" || (char === ">" && !angle)) invalid = true;
    if (char === "<") angle++;
    if (char === ">") angle = Math.max(0, angle - 1);
    if ((char === "," || char === ";") && !angle) finish(i);
    else syntax += char;
  }
  finish(header.length);
  return entries;
}

export function ghostCardSummaryRecipients(fields: GhostCardFormField[]) {
  return fields
    .filter(field => field.value.trim() || (field.name !== "bcc" && !field.collapsed))
    .map(field => ({ field, entries: ghostCardRecipients(field.value) }));
}

export function fitGhostCardRecipients(
  available: number,
  groups: { label: number; chips: number[]; more: number[] }[],
  gap = 4,
): number[] {
  const counts = groups.map((group) => group.chips.length);
  const width = (index: number, count: number) => {
    const group = groups[index],
      remaining = group.chips.length - count;
    return (
      group.label +
      gap +
      group.chips.slice(0, count).reduce((a, b) => a + b + gap, 0) +
      (remaining || !group.chips.length ? group.more[remaining] : -gap)
    );
  };
  const total = () =>
    counts.reduce((sum, count, i) => sum + width(i, count), 0);
  while (total() > available) {
    let candidate = -1;
    const hasExtraNames = counts.some((count) => count > 1);
    counts.forEach((count, i) => {
      if (
        count > (hasExtraNames ? 1 : 0) &&
        (candidate < 0 ||
          !hasExtraNames ||
          width(i, count) > width(candidate, counts[candidate]))
      )
        candidate = i;
    });
    if (candidate < 0) break;
    counts[candidate]--;
  }
  for (let i = 0; i < groups.length; i++) {
    while (counts[i] < groups[i].chips.length) {
      counts[i]++;
      if (total() > available) {
        counts[i]--;
        break;
      }
    }
  }
  return counts;
}

export function readGhostCardFormChange(html: string): string | undefined {
  const match = /<div\b[^>]*\sdata-ghost-change="([a-zA-Z0-9_:-]{1,128})"/.exec(
    html,
  );
  return readGhostCardForm(html) && match ? match[1] : undefined;
}
export function parseGhostCardFormValues(
  value: unknown,
): Record<string, string> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const entries = Object.entries(value);
  if (!entries.length || entries.length > 16) return null;
  if (
    entries.some(
      ([name, text]) =>
        !NAME.test(name) ||
        ["__proto__", "constructor", "prototype"].includes(name) ||
        typeof text !== "string" ||
        text.length > ghostCardFieldMaxValue(name),
    )
  )
    return null;
  if (JSON.stringify(value).length > 200000) return null;
  return Object.fromEntries(entries) as Record<string, string>;
}
export function readGhostCardForm(html: string): GhostCardFormField[] | null {
  const matches = [...html.matchAll(/<div\b[^>]*\sdata-ghost-form="([^"]*)"/g)];
  if (matches.length !== 1) return null;
  return parseGhostCardForm(
    matches[0][1]
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&amp;/g, "&"),
  );
}

export function omitGhostCardFormPreview(html: string): string {
  if (!readGhostCardForm(html)) return html;
  const doc = parseFragment(html);
  let removed = false;
  const visit = (parent: DefaultTreeAdapterTypes.ParentNode) => {
    parent.childNodes = parent.childNodes.filter(node => {
      if ('tagName' in node) {
        const form = node.tagName === 'div' && node.attrs.find(a => a.name === 'data-ghost-form');
        if (form && parseGhostCardForm(form.value)) { removed = true; return false; }
        if (node.tagName === 'style' || node.tagName === 'script') return false;
      }
      if ('childNodes' in node) visit(node);
      return true;
    });
  };
  visit(doc);
  return removed ? serialize(doc) : html;
}

export const PLUGIN_CARD_REMOTE_SESSION_LINKS_PRIMITIVE = 'plugin-card-remote-session-links';

export interface GhostCardSessionLink {
  sessionId: string;
  deviceId?: string;
}

const GHOST_CARD_SESSION_LINK_RE = /^cindy:\/\/session\/([A-Za-z0-9_-]{1,128})(?:\?device=([A-Za-z0-9_-]{1,128}))?$/;

export function parseGhostCardSessionLink(url: string): GhostCardSessionLink | null {
  if (typeof url !== 'string') return null;
  const match = GHOST_CARD_SESSION_LINK_RE.exec(url);
  if (!match) return null;
  const [, sessionId, deviceId] = match;
  if (deviceId === 'local') return null;
  return deviceId ? { sessionId, deviceId } : { sessionId };
}

export function ghostCardSessionLinkId(url: string): string | null {
  return parseGhostCardSessionLink(url)?.sessionId ?? null;
}
