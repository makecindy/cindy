export interface InvokeResultDelta {
  base: string;
  length: number;
  sample: number;
  patch?: InvokeResultPatch;
  gzipBase64?: string;
}

export type InvokeResultPatch =
  | { s: unknown }
  | { a: Array<number | [unknown]> }
  | { o: Record<string, InvokeResultPatch> };

export const INVOKE_DELTA_CHANNELS: ReadonlySet<string> = new Set([
  'local-db:sessions:list',
  'maker:remote-resources:list',
  'maker:schedule:list',
  'maker:schedule:list-sidebar-index-runs',
  'ghosts:composer-list',
]);

export function isInvokeDeltaChannel(channel: string | undefined): boolean {
  return typeof channel === 'string' && INVOKE_DELTA_CHANNELS.has(channel);
}

const MAX_DELTA_RATIO = 0.5;
const MAX_DEPTH = 2;

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

function samePlainKeys(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const left = Object.keys(a);
  const right = Object.keys(b);
  return left.length === right.length && left.every((key, index) => key === right[index]);
}

function diff(base: unknown, next: unknown, depth: number): InvokeResultPatch | undefined {
  if (depth < MAX_DEPTH && Array.isArray(base) && Array.isArray(next)) {
    const byText = new Map<string, number>();
    base.forEach((element, index) => {
      const text = JSON.stringify(element);
      if (!byText.has(text)) byText.set(text, index);
    });
    let reused = 0;
    let inPlace = base.length === next.length;
    const a = next.map((element, position): number | [unknown] => {
      const index = byText.get(JSON.stringify(element));
      if (index === undefined) {
        inPlace = false;
        return [element];
      }
      reused += 1;
      if (index !== position) inPlace = false;
      return index;
    });
    if (inPlace) return undefined;
    return reused > 0 ? { a } : { s: next };
  }
  if (depth < MAX_DEPTH && isPlainObject(base) && isPlainObject(next) && samePlainKeys(base, next)) {
    const o: Record<string, InvokeResultPatch> = {};
    let changed = false;
    for (const key of Object.keys(next)) {
      const child = diff(base[key], next[key], depth + 1);
      if (child) {
        o[key] = child;
        changed = true;
      }
    }
    return changed ? { o } : undefined;
  }
  return JSON.stringify(base) === JSON.stringify(next) ? undefined : { s: next };
}

function apply(base: unknown, patch: InvokeResultPatch | undefined, depth: number, budget: { left: number }): unknown {
  if (patch === undefined) return base;
  if (!isPlainObject(patch)) throw new Error('invalid delta patch');
  if ('s' in patch) return patch.s;
  if (depth >= MAX_DEPTH) throw new Error('delta patch too deep');
  if ('a' in patch) {
    if (!Array.isArray(base) || !Array.isArray(patch.a)) throw new Error('invalid array delta');
    const lengths = new Map<number, number>();
    return patch.a.map((entry) => {
      if (typeof entry === 'number') {
        if (!Number.isInteger(entry) || entry < 0 || entry >= base.length) throw new Error('invalid array delta index');
        let length = lengths.get(entry);
        if (length === undefined) {
          length = JSON.stringify(base[entry])?.length ?? 4;
          lengths.set(entry, length);
        }
        budget.left -= length;
        if (budget.left < 0) throw new Error('delta result too large');
        return base[entry];
      }
      if (!Array.isArray(entry) || entry.length !== 1) throw new Error('invalid array delta element');
      return entry[0];
    });
  }
  if ('o' in patch) {
    if (!isPlainObject(base) || !isPlainObject(patch.o)) throw new Error('invalid object delta');
    for (const key of Object.keys(patch.o)) {
      if (!Object.prototype.hasOwnProperty.call(base, key)) throw new Error('invalid object delta key');
    }
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(base)) {
      const child = Object.prototype.hasOwnProperty.call(patch.o, key) ? patch.o[key] : undefined;
      result[key] = apply(base[key], child, depth + 1, budget);
    }
    return result;
  }
  throw new Error('invalid delta patch');
}

const SAMPLE_POINTS = 8192;

export function sampleInvokeResultText(text: string): number {
  const step = Math.max(1, Math.floor(text.length / SAMPLE_POINTS));
  let hash = (0x811c9dc5 ^ text.length) >>> 0;
  for (let index = 0; index < text.length; index += step) hash = Math.imul(hash ^ text.charCodeAt(index), 0x01000193);
  return Math.imul(hash ^ text.charCodeAt(text.length - 1), 0x01000193) >>> 0;
}

export function applyInvokeResultPatchValue(baseText: string, patch: InvokeResultPatch, maxChars: number): { value: unknown; text: string } {
  const value = apply(JSON.parse(baseText), patch, 0, { left: maxChars });
  const text = JSON.stringify(value);
  if (typeof text !== 'string' || text.length > maxChars) throw new Error('delta result too large');
  return { value, text };
}

export function applyInvokeResultPatch(baseText: string, patch: InvokeResultPatch, maxChars: number): string {
  return applyInvokeResultPatchValue(baseText, patch, maxChars).text;
}

export function computeInvokeResultPatch(baseText: string, nextText: string, maxChars: number): InvokeResultPatch | null {
  let base: unknown;
  let next: unknown;
  try {
    base = JSON.parse(baseText);
    next = JSON.parse(nextText);
  } catch {
    return null;
  }
  const patch = diff(base, next, 0);
  if (!patch || 's' in patch) return null;
  if (JSON.stringify(patch).length > nextText.length * MAX_DELTA_RATIO) return null;
  try {
    if (applyInvokeResultPatch(baseText, patch, maxChars) !== nextText) return null;
  } catch {
    return null;
  }
  return patch;
}

const MAX_BASE_ENTRIES = 64;
const MAX_BASE_ENTRIES_PER_PEER = 10;
const MAX_BASE_CHARS = 8 * 1024 * 1024;
const MAX_BASE_CHARS_PER_PEER = MAX_BASE_CHARS / 2;

interface DeltaBaseSnapshot {
  tag: string;
  text: string;
}

interface DeltaBaseSlot {
  confirmed?: DeltaBaseSnapshot;
  previous?: DeltaBaseSnapshot;
  latest: DeltaBaseSnapshot;
}

function slotCharCount(slot: DeltaBaseSlot): number {
  let total = slot.latest.text.length;
  if (slot.confirmed && slot.confirmed.tag !== slot.latest.tag) {
    total += slot.confirmed.text.length;
  }
  if (
    slot.previous
    && slot.previous.tag !== slot.latest.tag
    && slot.previous.tag !== slot.confirmed?.tag
  ) {
    total += slot.previous.text.length;
  }
  return total;
}

export class InvokeDeltaBases {
  private readonly entries = new Map<string, DeltaBaseSlot>();
  private chars = 0;

  get(src: string, requestKey: string, expectedTag?: string): { tag: string; text: string } | undefined {
    const slot = this.entries.get(`${src}\u0000${requestKey}`);
    if (!slot) return undefined;
    if (expectedTag === undefined) return slot.latest;
    if (slot.latest.tag === expectedTag) return slot.latest;
    if (slot.confirmed?.tag === expectedTag) return slot.confirmed;
    if (slot.previous?.tag === expectedTag) return slot.previous;
    return undefined;
  }

  remember(src: string, requestKey: string, tag: string, text: string, matchedClientTag?: string): void {
    const key = `${src}\u0000${requestKey}`;
    const existing = this.entries.get(key);
    if (existing) {
      this.chars -= slotCharCount(existing);
      this.entries.delete(key);
    }
    if (text.length > MAX_BASE_CHARS_PER_PEER) return;

    const latest: DeltaBaseSnapshot = { tag, text };
    let confirmed: DeltaBaseSnapshot | undefined;
    if (matchedClientTag !== undefined && matchedClientTag !== tag && existing) {
      if (existing.latest.tag === matchedClientTag) confirmed = existing.latest;
      else if (existing.confirmed?.tag === matchedClientTag) confirmed = existing.confirmed;
      else if (existing.previous?.tag === matchedClientTag) confirmed = existing.previous;
    }
    let previous: DeltaBaseSnapshot | undefined =
      existing && existing.latest.tag !== tag && existing.latest.tag !== confirmed?.tag
        ? existing.latest
        : existing?.previous && existing.previous.tag !== tag && existing.previous.tag !== confirmed?.tag
          ? existing.previous
          : undefined;

    let slot: DeltaBaseSlot = {
      ...(confirmed ? { confirmed } : {}),
      ...(previous ? { previous } : {}),
      latest,
    };
    if (slotCharCount(slot) > MAX_BASE_CHARS_PER_PEER && previous) {
      previous = undefined;
      slot = { ...(confirmed ? { confirmed } : {}), latest };
    }
    if (slotCharCount(slot) > MAX_BASE_CHARS_PER_PEER && confirmed) {
      confirmed = undefined;
      slot = { latest };
    }

    this.entries.set(key, slot);
    this.chars += slotCharCount(slot);
    const prefix = `${src}\u0000`;
    this.reclaim([...this.entries.keys()].filter((entry) => entry.startsWith(prefix)), MAX_BASE_ENTRIES_PER_PEER, MAX_BASE_CHARS_PER_PEER);
    this.reclaim([...this.entries.keys()], MAX_BASE_ENTRIES, MAX_BASE_CHARS);
  }

  private reclaim(oldestFirst: string[], maxEntries: number, maxChars: number): void {
    const excessEntries = Math.max(0, oldestFirst.length - maxEntries);
    for (const key of oldestFirst.slice(0, excessEntries)) this.delete(key);
    const kept = oldestFirst.slice(excessEntries);
    let chars = kept.reduce((sum, key) => sum + slotCharCount(this.entries.get(key)!), 0);
    for (const snapshot of ['previous', 'confirmed'] as const) {
      for (const key of kept) {
        if (chars <= maxChars) return;
        chars -= this.dropSnapshot(key, snapshot);
      }
    }
    for (const key of kept.slice(0, -1)) {
      if (chars <= maxChars) return;
      chars -= slotCharCount(this.entries.get(key)!);
      this.delete(key);
    }
  }

  private dropSnapshot(key: string, snapshot: 'previous' | 'confirmed'): number {
    const slot = this.entries.get(key)!;
    const before = slotCharCount(slot);
    delete slot[snapshot];
    const freed = before - slotCharCount(slot);
    this.chars -= freed;
    return freed;
  }

  private delete(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.chars -= slotCharCount(entry);
    this.entries.delete(key);
  }

  forgetPeer(src: string): void {
    const prefix = `${src}\u0000`;
    for (const key of [...this.entries.keys()]) if (key.startsWith(prefix)) this.delete(key);
  }

  clear(): void {
    this.entries.clear();
    this.chars = 0;
  }
}
