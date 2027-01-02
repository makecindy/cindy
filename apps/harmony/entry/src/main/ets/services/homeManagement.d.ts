import { Row } from './workspace';
export const offlinePreviewCount: number;
export function managementText(locale: string, key: string, values?: Record<string, string | number>): string;
export function taskErrorTitle(locale: string, reason: string, rawError?: string, waitingForComputer?: boolean): string;
export interface ManagedDevice {
  section: string;
  rawName: string;
  ready: boolean;
  status: string;
  subtitle: string;
  fields: Row[];
}
export interface ScheduleRunInfo {
  id: string;
  status: string;
  startedAt: string;
  finishedAt: string;
  sessionId: string;
  summary: string;
  error: string;
}
export interface ManageRow {
  id: string;
  title: string;
  detail: string;
  actions: string[];
  device?: ManagedDevice;
  run?: ScheduleRunInfo;
}
export interface ScheduleFields {
  name: string;
  prompt: string;
  cron: string;
  zone: string;
  workingDir?: string;
  model?: string;
}
export interface PeerUpdateStatus {
  state: string;
  currentVersion: string;
  targetVersion: string;
  busy: boolean;
  activeTaskCount: number;
  autoRelaunchOnIdle: boolean;
  canManageAutoUpdate: boolean;
  errorCode: string;
}
export interface MachineStatusInfo {
  cpuPercent: number;
  memTotalGb: number;
  memAvailGb: number;
  diskFreeGb: number;
  runningTasks: number;
}
export interface SessionImportItem {
  id: string;
  title: string;
  subtitle: string;
}
export interface SessionImportList {
  items: SessionImportItem[];
  unsupported: boolean;
}
export interface SessionImportResult {
  importedCount: number;
  failedCount: number;
  sessionId: string;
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
export interface PluginDetailInfo {
  id: string;
  pluginId: string;
  installed: boolean;
  builtin: boolean;
  enabled: boolean;
  name: string;
  version: string;
  author: string;
  description: string;
  permissions: string[];
  tools: string[];
  hasReadme: boolean;
  readmeText?: string;
  actions: ResourceAction[];
}
export interface PluginActionEffect {
  kind: string;
  value: string;
}
import { DeviceControls } from './deviceControls';
export class ManagementView {
  controls(id:string):DeviceControls;
  list(): Promise<ManageRow[]>;
  device(action: string, id: string, value?: string): Promise<void>;
  peerUpdateStatus(hostId: string, forceRefresh?: boolean): Promise<PeerUpdateStatus>;
  peerUpdateInstall(hostId: string, expectedVersion: string): Promise<void>;
  peerUpdatePolicy(hostId: string, autoRelaunchOnIdle: boolean): Promise<void>;
  deviceMachineStatus(hostId: string): Promise<MachineStatusInfo | null>;
  listSessionImports(hostId: string): Promise<SessionImportList>;
  importSessions(hostId: string, keys: string[]): Promise<SessionImportResult>;
  schedule(id: string): Promise<ScheduleFields>;
  writeSchedule(id: string, fields: ScheduleFields): Promise<void>;
  scheduleAction(action: string, id: string): Promise<ManageRow[]>;
  scheduleRowsAfter(rows: ManageRow[], action: string, id: string): ManageRow[];
  plugin(action: string, id: string, confirm: (message: string) => Promise<boolean>): Promise<void>;
  pluginDetail(id: string): Promise<PluginDetailInfo>;
  pluginReadme(pluginId: string): Promise<string>;
  runPluginAction(pluginId: string, actionId: string, values?: Record<string, string>): Promise<PluginActionEffect[]>;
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
