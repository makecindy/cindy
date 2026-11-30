import { readRemoteTextSnapshot, reconcileRemoteText } from './protocol.generated';

function rowKey(row) { return row.clientId || row.id.replace(/^history-live:/, ''); }
function provisional(row) { return row.streaming || row.id.startsWith('history-live:'); }

// maker:event and the Host history view are independent deliveries of the same
// assistant block. Own only the unsaved text here. The workspace keeps the Host
// rows intact for paging, message actions and offline storage.
export class TaskTextStream {
  constructor() {
    this.pending = new Map();
    this.history = new Map();
    this.retired = new Set();
    this.serial = 0;
  }

  acceptHistory(rows) {
    this.source = undefined;
    this.history.clear();
    let duplicates = false;
    for (const row of rows) {
      if (row.role !== 'assistant') continue;
      const key = rowKey(row), prior = this.history.get(key);
      if (prior) {
        duplicates = true;
        if (provisional(row) && (!provisional(prior) || prior.title.length >= row.title.length)) continue;
      }
      this.history.set(key, row);
      if (row.id !== key) this.history.set(row.id, row);
    }
    if (duplicates) rows = rows.filter(row => row.role !== 'assistant' || this.history.get(rowKey(row)) === row);
    // Opening a work range can be the first time its stored commentary arrives.
    // The same row must supersede the tail even when the range is closed again.
    for (const group of rows) {
      for (const row of group.rangeRows || []) {
        if (row.role !== 'assistant') continue;
        const key = rowKey(row);
        if (!this.history.has(key) || !provisional(row)) this.history.set(key, row);
      }
      for (const id of group.rangeLiveIds || []) {
        if (id.startsWith('history-live:')) this.retire(id.slice('history-live:'.length));
      }
    }
    const claimed = new Set();
    for (const [key, block] of this.pending) {
      let match = this.history.get(block.id);
      if (!block.id) {
        // Older Hosts can omit persistId. Match only new rows after the
        // stream's original tail, within the same user turn.
        const anchor = block.anchor;
        const start = anchor ? rows.findIndex(row => rowKey(row) === anchor) : -1;
        if (!anchor || start >= 0) {
          for (let i = start + 1; i < rows.length; i++) {
            const row = rows[i];
            if (row.role === 'user') break;
            if (row.role === 'assistant' && !claimed.has(rowKey(row)) && row.title && block.text &&
                (row.title.startsWith(block.text) || block.text.startsWith(row.title))) {
              match = row;
              break;
            }
          }
        }
      }
      if (!match) {
        if (this.retired.has(block.id)) {
          this.pending.delete(key);
          if (this.current === key) this.current = undefined;
        }
        continue;
      }
      claimed.add(rowKey(match));
      if (!provisional(match)) {
        this.retire(rowKey(match));
        this.pending.delete(key);
        if (this.current === key) this.current = undefined;
      } else {
        block.id = rowKey(match);
        if (match.title.startsWith(block.text)) block.text = match.title;
      }
    }
    this.tail = rows.length ? rowKey(rows[rows.length - 1]) : undefined;
    return rows;
  }

  retire(id) {
    this.retired.add(id);
    // A Host refresh can subsequently fold the stored row into a work range.
    if (this.retired.size > 128) this.retired.delete(this.retired.values().next().value);
  }

  finish() {
    this.boundary();
    for (const block of this.pending.values()) block.ended = true;
  }

  boundary() { this.current = undefined; }

  update(payload) {
    const event = payload.event, data = event.data;
    const snapshot = readRemoteTextSnapshot(event);
    const truncated = event.__deviceLinkTruncated || data.__deviceLinkTruncated;
    if (truncated || !data.text) return;
    const id = payload.persistId?.trim();
    const row = id && this.history.get(id);
    if (this.retired.has(id)) return;
    if (row && !provisional(row)) {
      this.retire(id);
      return;
    }
    const active = this.pending.get(this.current);
    let key = id || this.current;
    // A final or repair can be the first packet to identify a legacy stream.
    if (id && active && !active.id && data.isFullText && data.text.startsWith(active.text)) key = this.current;
    const existing = this.pending.get(key) || (id && [...this.pending.values()].find(b => b.id === id));
    if (existing) key = existing.key;
    else if (!key) key = 'local:' + (++this.serial);
    const block = existing || { key, id, text:row?.title || '', anchor:this.tail, createdAt:snapshot?.createdAt || new Date().toISOString() };
    if ((block.final || block.ended) && !data.isFinal) return;
    if (id) block.id = id;
    if (data.isFinal) {
      block.text = data.isFullText || data.text.startsWith(block.text) ? data.text :
        block.text.startsWith(data.text) ? block.text : block.text + data.text;
      block.final = true;
    } else {
      // Older senders can mark full text without a separate isFinal flag.
      block.text = reconcileRemoteText(block.text, data.text, { snapshot: data.isFullText === true, durable: false });
      if (row?.title && row.title.startsWith(block.text)) block.text = row.title;
    }
    this.source = undefined;
    this.pending.set(key, block);
    this.current = block.final || block.ended ? undefined : key;
    return !block.ended;
  }

  project(rows) {
    if (!this.pending.size) return rows;
    if (this.source === rows) return this.projected;
    const result = [...rows];
    for (const block of this.pending.values()) {
      const source = block.id && this.history.get(block.id);
      if (source) {
        const i = result.findIndex(row => row.id === source.id);
        if (i >= 0 && block.text.length > source.title.length && block.text.startsWith(source.title)) {
          result[i] = { ...result[i], title:block.text };
        }
      } else {
        result.push({ id:'stream:' + block.key, clientId:block.id || '', role:'assistant', title:block.text, createdAt:block.createdAt });
      }
    }
    this.source = rows;
    this.projected = result;
    return result;
  }

  get live() { return this.pending.get(this.current)?.text || ''; }
}
