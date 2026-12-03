import { Row } from './workspace';
export const offlinePreviewCount: number;
export function managementText(locale: string, key: string, values?: Record<string, string | number>): string;
export interface ManagedDevice {
  section: string;
  rawName: string;
  ready: boolean;
  status: string;
  subtitle: string;
  fields: Row[];
}
export interface ManageRow {
  id: string;
  title: string;
  detail: string;
  actions: string[];
  device?: ManagedDevice;
}
export interface ScheduleFields {
  name: string;
  prompt: string;
  cron: string;
  zone: string;
}
export interface ManagedField {
  id: string;
  title: string;
  kind: string;
  required: boolean;
  options: Row[];
}
export interface ResourceAction {
  id: string;
  title: string;
  confirmation: string;
  fields: ManagedField[];
}
export interface ResourceDetail {
  title: string;
  detail: string;
  actions: ResourceAction[];
}
export class ManagementView {
  list(): Promise<ManageRow[]>;
  device(action: string, id: string, value?: string): Promise<void>;
  schedule(id: string): Promise<ScheduleFields>;
  writeSchedule(id: string, fields: ScheduleFields): Promise<void>;
  scheduleAction(action: string, id: string): Promise<ManageRow[]>;
  plugin(action: string, id: string, confirm: (message: string) => Promise<boolean>): Promise<void>;
  collection(id: string, cursor?: string): Promise<{ rows: ManageRow[]; cursor: string }>;
  detail(id: string): Promise<ResourceDetail>;
  collectionActions(): ResourceAction[];
  act(
    id: string,
    action: string,
    values: Record<string, string>,
  ): Promise<{ kind: string; id: string; value: string }[]>;
  close(): void;
}
export interface DrawerPlan { id:string; name:string; value:string; fill:number; level:string; when:string; stale:boolean }
export interface DrawerDay { fraction:number; segments:number[] }
export interface DrawerUsage { kind:string; host?:string; name?:string; local?:boolean; day?:string; tokens?:string; plans?:DrawerPlan[]; bars?:DrawerDay[]; colors?:string[]; extra?:number; stale?:string }
export interface DrawerReads {
  binding():string;
  usage(visible:()=>boolean):Promise<DrawerUsage>;
  unread(visible:()=>boolean):Promise<boolean>;
}
export class HomeManagement {
  drawer:DrawerReads;
  open(kind: string, host?: string): ManagementView;
}
