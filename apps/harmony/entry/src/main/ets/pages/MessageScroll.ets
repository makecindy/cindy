import { Row as MessageRow } from '../services/workspace';

// Task dragging detaches after 8 vp and reattaches within 24 vp on the way back.
// Group conversations use a single 48 vp band, as on Android.
@Observed
export class MessageScrollPosition {
  following: boolean = true;
  away: boolean = false;
  unread: boolean = false;
  private height: number = 0;
  private userScroll: boolean = false;

  pin(): void {
    this.following = true; this.away = false; this.unread = false;
  }

  beforeScroll(source: ScrollSource): void {
    this.userScroll = source === ScrollSource.DRAG || source === ScrollSource.FLING ||
      source === ScrollSource.OTHER_USER_INPUT || source === ScrollSource.SCROLL_BAR || source === ScrollSource.SCROLL_BAR_FLING;
  }

  resize(list: Scroller, last: number, height: number, group: boolean = false): void {
    const resized = this.height > 0 && this.height !== height;
    this.height = height;
    if (!resized || height <= 0) return;
    if (this.following) list.scrollEdge(Edge.Bottom);
    else this.measure(list, last, 0, group);
  }

  measure(list: Scroller, last: number, delta: number, group: boolean = false): void {
    if (last < 0) { this.pin(); return; }
    if (this.height <= 0) return;
    if (list.isAtEnd()) { this.pin(); return; }
    if (this.following && (!this.userScroll || delta >= 0)) return;
    const tail = list.getItemRect(last);
    const gap = tail.height > 0 ? Math.max(0, tail.y + tail.height - this.height) : Infinity;
    if (gap <= 1 || (delta > 0 && this.userScroll && (group ? gap < 48 : gap <= 24))) {
      this.pin();
    } else if (!this.following || (group ? gap >= 48 : gap > 8)) {
      this.following = false;
      this.away = true;
    }
  }

  observeTail(previous: MessageRow | undefined, rows: MessageRow[], room: boolean = false): void {
    const tail = rows[rows.length - 1];
    if (!tail) { this.pin(); return; }
    if (this.following || !previous || previous.id === tail.id) return;
    if (room) {
      // Server rooms page by sequence. Computer-hosted rooms send an ordered snapshot.
      const seen = previous.seq ? BigInt(previous.seq) : undefined;
      const anchor = seen === undefined ? rows.findIndex((row: MessageRow) => row.id === previous.id) : -1;
      const incoming = rows.some((row: MessageRow, index: number) => {
        const newer = seen === undefined ? anchor >= 0 && index > anchor : !!row.seq && BigInt(row.seq) > seen;
        return newer && row.role !== 'user' && row.interactive !== false;
      });
      if (!incoming) return;
    }
    this.unread = true;
  }

  jump(list: Scroller, last: number): void {
    this.pin();
    if (last >= 0) list.scrollToIndex(last, true, ScrollAlign.END);
  }
}
