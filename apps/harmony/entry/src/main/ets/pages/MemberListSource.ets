import { GroupMember } from '../services/workspace';

export class MemberListSource implements IDataSource {
  private rows: GroupMember[] = [];
  private listeners = new Set<DataChangeListener>();

  totalCount(): number { return this.rows.length; }
  getData(index: number): GroupMember { return this.rows[index]; }
  registerDataChangeListener(listener: DataChangeListener): void { this.listeners.add(listener); }
  unregisterDataChangeListener(listener: DataChangeListener): void { this.listeners.delete(listener); }

  replace(members: GroupMember[]): void {
    this.rows = members;
    this.listeners.forEach((listener: DataChangeListener) => listener.onDatasetChange([{ type: DataOperationType.RELOAD }]));
  }
}
