function stripWordFadeStyleProps(raw: string | null): string {
  if (!raw) return '';
  return raw.replace(/--wf-[a-z-]+:\s*[^;]+;?/gi, '').replace(/\s+/g, '');
}

function isCompletedFade(record: MutationRecord): boolean {
  if (record.type !== 'attributes' || !(record.target instanceof HTMLElement)
    || !record.target.hasAttribute('data-wf-key')) return false;
  const element = record.target;
  if (record.attributeName === 'style') {
    return stripWordFadeStyleProps(record.oldValue) === stripWordFadeStyleProps(element.getAttribute('style'));
  }
  if (record.attributeName === 'data-stream-marker') {
    return element.tagName === 'LI' && record.oldValue !== null && !element.hasAttribute('data-stream-marker');
  }
  if (record.attributeName !== 'class' || element.tagName !== 'SPAN' || record.oldValue === null) return false;
  const before = record.oldValue.split(/\s+/).filter(Boolean);
  return before.includes('stream-word') &&
    before.filter(name => name !== 'stream-word').join(' ') === Array.from(element.classList).join(' ');
}

export function findViewportRange(tops: readonly number[], bottoms: readonly number[], top: number, bottom: number) {
  let lo = 0, hi = bottoms.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (bottoms[mid] < top) lo = mid + 1; else hi = mid;
  }
  const start = lo;
  lo = start; hi = tops.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (tops[mid] <= bottom) lo = mid + 1; else hi = mid;
  }
  return { start, end: lo };
}

export class MessageViewportGeometry {
  rows: HTMLElement[] = [];
  keys: string[] = [];
  tops: number[] = [];
  bottoms: number[] = [];
  origin = 0;
  private sizes: number[] = [];
  private rowIndices = new Map<HTMLElement, number>();
  private gaps: number[] = [];
  private dirty = new Set<HTMLElement>();
  private structure = true;
  private full = true;
  private width = -1;
  private itemsWidth = -1;
  private itemsHeight = -1;
  private observer: ResizeObserver | null = null;

  get invalid() { return this.full || this.structure || this.dirty.size > 0; }

  observe(observer: ResizeObserver | null) {
    this.observer = observer;
    if (observer) for (const row of this.rows) observer.observe(row);
  }

  resize(row: HTMLElement, height?: number) {
    const index = this.rowIndices.get(row);
    if (index !== undefined && (height == null || Math.abs(height - this.sizes[index]) > 0.01)) this.dirty.add(row);
  }

  mutations(records: MutationRecord[], items: HTMLElement) {
    for (const record of records) {
      if (isCompletedFade(record)) continue;
      if (record.target === items) {
        if (record.type === 'childList') this.structure = true;
        else this.full = true;
        continue;
      }
      let row = record.target instanceof HTMLElement ? record.target : record.target.parentElement;
      while (row && row.parentElement !== items) row = row.parentElement;
      if (row) this.dirty.add(row);
    }
  }

  refresh(root: HTMLElement, items: HTMLElement, remembered: Map<string, number>) {
    if (this.structure) {
      const rows = Array.from(items.children) as HTMLElement[];
      const keys = rows.map(row => row.dataset.renderItemKey ?? '');
      if (keys.length !== this.keys.length || keys.some((key, i) => key !== this.keys[i])) this.full = true;
      const next = new Map<HTMLElement, number>();
      for (let i = 0; i < rows.length; i++) next.set(rows[i], i);
      for (const row of this.rowIndices.keys()) if (!next.has(row)) { this.observer?.unobserve(row); this.dirty.delete(row); }
      for (const row of rows) if (!this.rowIndices.has(row)) { this.dirty.add(row); this.observer?.observe(row); }
      this.rowIndices = next;
      this.rows = rows; this.keys = keys; this.structure = false;
    }
    const width = root.clientWidth, itemsWidth = items.clientWidth, itemsHeight = items.clientHeight;
    this.full ||= this.width !== width || this.itemsWidth !== itemsWidth ||
      (this.itemsHeight !== itemsHeight && this.dirty.size === 0);
    const boxes = new Map<number, DOMRect>();
    const box = (index: number) => {
      let result = boxes.get(index);
      if (!result) { result = this.rows[index].getBoundingClientRect(); boxes.set(index, result); }
      return result;
    };
    this.origin = this.rows.length ? box(0).top + root.scrollTop - root.getBoundingClientRect().top : 0;
    if (!this.full && !this.dirty.size) return;
    const changed: number[] = [];
    for (let i = 0; i < this.rows.length; i++) if (this.full || this.dirty.has(this.rows[i])) changed.push(i);
    if (this.full) { this.sizes = []; this.gaps = []; }
    for (const i of changed) {
      box(i);
      if (i > 0) box(i - 1);
      if (i + 1 < this.rows.length) box(i + 1);
    }
    for (const [i, rect] of boxes) {
      this.sizes[i] = rect.height;
      if (this.keys[i] && !this.rows[i].hasAttribute('data-message-placeholder')) remembered.set(this.keys[i], rect.height);
    }
    for (const i of changed) {
      this.gaps[i] = i === 0 ? 0 : box(i).top - box(i - 1).bottom;
      if (i + 1 < this.rows.length) this.gaps[i + 1] = box(i + 1).top - box(i).bottom;
    }
    this.tops = []; this.bottoms = [];
    let offset = 0;
    for (let i = 0; i < this.rows.length; i++) {
      offset += this.gaps[i]; this.tops.push(offset);
      offset += this.sizes[i]; this.bottoms.push(offset);
    }
    this.width = width; this.itemsWidth = itemsWidth; this.itemsHeight = itemsHeight;
    this.full = false; this.dirty.clear();
  }

  range(position: number, height: number, overscan: number) {
    const relative = position - this.origin;
    const { start, end } = findViewportRange(this.tops, this.bottoms, relative - overscan, relative + height + overscan);
    let lower = -Infinity, upper = Infinity;
    const boundary = (value: number) => {
      if (value <= position) lower = Math.max(lower, value);
      if (value >= position) upper = Math.min(upper, value);
    };
    for (const i of [start - 1, start]) if (i >= 0 && i < this.rows.length) boundary(this.origin + this.bottoms[i] + overscan);
    for (const i of [end - 1, end]) if (i >= 0 && i < this.rows.length) boundary(this.origin + this.tops[i] - height - overscan);
    let anchorIndex = findViewportRange(this.tops, this.bottoms, relative, relative + height).start;
    while (anchorIndex < this.rows.length && (this.bottoms[anchorIndex] <= relative || this.sizes[anchorIndex] === 0)) anchorIndex++;
    return { keys: this.keys.slice(start, end).filter(Boolean), lower, upper,
      anchorElement: this.rows[anchorIndex] ?? null,
      anchor: anchorIndex < this.keys.length ? { key: this.keys[anchorIndex], offset: this.origin + this.tops[anchorIndex] - position } : null };
  }
}
