export class MemberListSource<T> implements IDataSource {
  private rows: T[] = [];
  private listeners = new Set<DataChangeListener>();

  totalCount(): number { return this.rows.length; }
  getData(index: number): T { return this.rows[index]; }
  registerDataChangeListener(listener: DataChangeListener): void { this.listeners.add(listener); }
  unregisterDataChangeListener(listener: DataChangeListener): void { this.listeners.delete(listener); }

  replace(members: T[]): void {
    this.rows = members;
    this.listeners.forEach((listener: DataChangeListener) => listener.onDatasetChange([{ type: DataOperationType.RELOAD }]));
  }
}
