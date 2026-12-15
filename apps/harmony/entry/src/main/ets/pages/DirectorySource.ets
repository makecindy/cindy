export interface DirectoryItem<T> {
  key: string;
  entry: T;
}

export class DirectorySource<T> implements IDataSource {
  private rows: DirectoryItem<T>[] = [];
  private listeners = new Set<DataChangeListener>();

  totalCount(): number { return this.rows.length; }
  getData(index: number): DirectoryItem<T> { return this.rows[index]; }
  registerDataChangeListener(listener: DataChangeListener): void { this.listeners.add(listener); }
  unregisterDataChangeListener(listener: DataChangeListener): void { this.listeners.delete(listener); }

  clear(): void {
    if (!this.rows.length) return;
    this.rows = [];
    this.listeners.forEach((listener: DataChangeListener) => listener.onDatasetChange([{ type: DataOperationType.RELOAD }]));
  }

  replace(entries: T[], keyOf: (entry: T) => string): void {
    const before = this.rows;
    const after = entries.map((entry: T): DirectoryItem<T> => ({ key: keyOf(entry), entry: entry }));
    this.rows = after;
    let start = 0;
    const length = Math.min(before.length, after.length);
    while (start < length && before[start].key === after[start].key) start++;
    if (start === length && before.length === after.length) return;
    let end = 0;
    while (end < length - start && before[before.length - end - 1].key === after[after.length - end - 1].key) end++;
    const removed = before.length - start - end;
    const added = after.length - start - end;
    let change: DataOperation = { type: DataOperationType.RELOAD };
    if (removed === 0) change = { type: DataOperationType.ADD, index: start, count: added };
    else if (added === 0) change = { type: DataOperationType.DELETE, index: start, count: removed };
    else if (removed === 1 && added === 1) change = { type: DataOperationType.CHANGE, index: start };
    this.listeners.forEach((listener: DataChangeListener) => listener.onDatasetChange([change]));
  }
}
