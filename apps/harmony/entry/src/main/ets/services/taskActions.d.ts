export interface TaskOption { id: string; title: string; detail?: string; selected?: boolean }
export interface ProjectDir { path: string; access: string }
export interface ProjectProfile { allowMute: boolean; notificationsMuted: boolean; name: string; defaultName: string; icon: string; icons: string[]; directories: ProjectDir[]; allowDirectories: boolean; allowAddDirectory: boolean }
export interface SharingState { active: boolean; link?: string; id?: string; members?: TaskOption[] }
export interface ResetOffer { key:string; count:number }
export interface UsageLine { label: string; value: string }
export interface CostLine { model:string; category:string; channel:string; source:string; estimated:boolean; cost:string }
export interface PrItem { id:string; title:string; url:string; pinned:boolean; archived:boolean; legacy:boolean }
export interface PrList { rows:PrItem[]; writable:boolean }
export interface RewindImpact { files:string[]; insertions:number; deletions:number; conversationOnly:boolean }
export interface QueuedRow extends TaskOption { edit:boolean; steer:boolean; remove:boolean; up:boolean; down:boolean; synthetic:boolean }
export interface ModeChoices {plan:boolean; collab:boolean}
export interface WorkerDirectories {path:string;parent:string;rows:TaskOption[]}
export interface WorkerSetup { role:string; prompt:string; model:string; device?:string; directory?:string; add?:boolean }
export interface GoalLimits { maxTurns:number|null; budgetTokens:number|null; noProgressLimit:number|null }
export interface SessionUsage { breakdown:CostLine[]; cost: string; context: string; provider: string; plan: string; accountOnly: boolean; contextRows:UsageLine[]; limits: UsageLine[] }
export interface GoalState extends GoalLimits { title:string; state:string; turns:number; tokens:number; reason:string }
export interface CollaborationState { active: boolean; canAdd:boolean; agents: string[]; roles:TaskOption[]; custom:boolean; devices:TaskOption[]; workers:TaskOption[] }
export interface SnoozeChoice { id: string; hours: number; until: string; time: string }
export interface SnoozePresets { indefiniteUntil: string; options: SnoozeChoice[] }
export interface PiTreeNode { id: string; role?: string; preview: string; label?: string; children: PiTreeNode[] }
export interface PiTreeSnapshot { roots: PiTreeNode[]; leafId: string | null; activePathIds: string[] }
export function snoozePresets(locale?: string): SnoozePresets;
export function normalizeExtraDirs(value: string[] | undefined): string[];
export interface ProjectEditor {
  project(): Promise<ProjectProfile>;
  saveProject(name: string, icon: string, directories: ProjectDir[], notificationsMuted?: boolean): Promise<void>;
}
export interface TaskPluginItem {
  id: string;
  name: string;
  version: string;
  enabled: boolean;
  description: string;
  toolCount: number;
}
export class TaskActions {
  active():boolean;
  pluginTrigger(text:string):string;
  paletteKind(text:string):string;
  palette(text:string):Promise<TaskOption[]>;
  desktopCommand(text:string):Promise<string>;
  refreshQueue():Promise<void>;
  queueFiles():TaskOption[];
  changeQueueFile(index:number):TaskOption[];
  addQueueFiles(kind:string):Promise<TaskOption[]>;
  editQueue(id:string):Promise<string>;
  endQueueEdit():Promise<void>;
  saveQueue(id:string,text:string):Promise<void>;
  moveQueue(id:string,action:string):Promise<boolean>;
  link(): string;
  sideAllowed(): boolean;
  sides(): Promise<TaskOption[]>;
  openSide(id: string, quote?: string): Promise<void>;
  deleteTask(): Promise<void>;
  snooze(until: string | null): Promise<void>;
  compact(instructions?: string): Promise<void>;
  sessionTree(): Promise<PiTreeSnapshot>;
  navigateTree(entryId: string): Promise<PiTreeSnapshot | null>;
  extraDirs(): string[];
  canEditExtraDirs(): boolean;
  setExtraDirs(dirs: string[]): Promise<string[]>;
  workspacePath(): string;
  removeMessage(id: string): Promise<void>;
  previewRewind(id: string): Promise<RewindImpact>;
  rewindTo(id: string): Promise<void>;
  moves(): Promise<TaskOption[]>;
  move(path: string): Promise<void>;
  tags(): Promise<TaskOption[]>;
  tag(id: string, add: boolean): Promise<void>;
  tagColors(): string[];
  manageTag(action:string,id:string,name?:string,color?:string):Promise<number>;
  resetOffer():Promise<ResetOffer|undefined>;
  hasResetOffer(key:string):boolean;
  resetQuota(key:string):Promise<string>;
  sharing(action: string, memberId?:string, expectedId?:string): Promise<SharingState>;
  project(): Promise<ProjectProfile>;
  saveProject(name: string, icon: string, directories: ProjectDir[], notificationsMuted?: boolean): Promise<void>;
  suggestTitle():Promise<string>;
  prLinks(action?:string,value?:string):Promise<PrList>;
  workerAgents(device:string):Promise<string[]>;
  workerModels(agent:string,device?:string):Promise<TaskOption[]>;
  usage(refresh?:boolean): Promise<SessionUsage>;
  plan(on: boolean): Promise<void>;
  goal(action: string, objective: string, limits?:GoalLimits): Promise<GoalState>;
  goalAfter(goal: GoalState, action: string): GoalState;
  modes():Promise<ModeChoices>;
  openWorker(id:string):Promise<void>;
  workerDirectory(device:string,path:string):Promise<WorkerDirectories>;
  collaboration(): Promise<CollaborationState>;
  changeCollaboration(agent: string, permission: string, stop: boolean, worker?:WorkerSetup): Promise<void>;
  taskPlugins(): Promise<TaskPluginItem[]>;
}
