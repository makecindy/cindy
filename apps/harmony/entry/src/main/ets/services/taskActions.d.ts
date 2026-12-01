export interface TaskOption { id: string; title: string; detail?: string; selected?: boolean }
export interface ProjectDir { path: string; access: string }
export interface ProjectProfile { name: string; defaultName: string; icon: string; icons: string[]; directories: ProjectDir[]; allowDirectories: boolean; allowAddDirectory: boolean }
export interface SharingState { active: boolean; link?: string; members?: string[] }
export interface UsageLine { label: string; value: string }
export interface CostLine { model:string; category:string; channel:string; source:string; estimated:boolean; cost:string }
export interface PrItem { id:string; title:string; url:string; pinned:boolean; archived:boolean; legacy:boolean }
export interface PrList { rows:PrItem[]; writable:boolean }
export interface RewindImpact { files:string[]; insertions:number; deletions:number; conversationOnly:boolean }
export interface WorkerSetup { role:string; prompt:string; model:string }
export interface GoalLimits { maxTurns:number|null; budgetTokens:number|null; noProgressLimit:number|null }
export interface SessionUsage { breakdown:CostLine[]; cost: string; context: string; provider: string; plan: string; accountOnly: boolean; contextRows:UsageLine[]; limits: UsageLine[] }
export interface GoalState extends GoalLimits { title:string; state:string; turns:number; tokens:number; reason:string }
export interface CollaborationState { active: boolean; agents: string[]; roles:TaskOption[]; custom:boolean }
export class TaskActions {
  link(): string;
  sideAllowed(): boolean;
  sides(): Promise<TaskOption[]>;
  openSide(id: string, quote?: string): Promise<void>;
  deleteTask(): Promise<void>;
  removeMessage(id: string): Promise<void>;
  previewRewind(id: string): Promise<RewindImpact>;
  rewindTo(id: string): Promise<void>;
  moves(): Promise<TaskOption[]>;
  move(path: string): Promise<void>;
  tags(): Promise<TaskOption[]>;
  tag(id: string, add: boolean): Promise<void>;
  sharing(action: string): Promise<SharingState>;
  project(): Promise<ProjectProfile>;
  saveProject(name: string, icon: string, directories: ProjectDir[]): Promise<void>;
  suggestTitle():Promise<string>;
  prLinks(action?:string,value?:string):Promise<PrList>;
  workerModels(agent:string):Promise<TaskOption[]>;
  usage(refresh?:boolean): Promise<SessionUsage>;
  plugins(): Promise<TaskOption[]>;
  plan(on: boolean): Promise<void>;
  goal(action: string, objective: string, limits?:GoalLimits): Promise<GoalState>;
  collaboration(): Promise<CollaborationState>;
  changeCollaboration(agent: string, permission: string, stop: boolean, worker?:WorkerSetup): Promise<void>;
}
