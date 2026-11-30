export interface TaskOption { id: string; title: string; detail?: string; selected?: boolean }
export interface ProjectDir { path: string; access: string }
export interface ProjectProfile { name: string; defaultName: string; icon: string; icons: string[]; directories: ProjectDir[]; allowDirectories: boolean; allowAddDirectory: boolean }
export interface SharingState { active: boolean; link?: string; members?: string[] }
export interface UsageLine { label: string; value: string }
export interface SessionUsage { cost: string; context: string; provider: string; plan: string; accountOnly: boolean; contextRows:UsageLine[]; limits: UsageLine[] }
export interface GoalState { title: string; state: string }
export interface CollaborationState { active: boolean; agents: string[] }
export class TaskActions {
  link(): string;
  sideAllowed(): boolean;
  sides(): Promise<TaskOption[]>;
  openSide(id: string, quote?: string): Promise<void>;
  deleteTask(): Promise<void>;
  removeMessage(id: string): Promise<void>;
  previewRewind(id: string): Promise<string[]>;
  rewindTo(id: string): Promise<void>;
  moves(): Promise<TaskOption[]>;
  move(path: string): Promise<void>;
  tags(): Promise<TaskOption[]>;
  tag(id: string, add: boolean): Promise<void>;
  sharing(action: string): Promise<SharingState>;
  project(): Promise<ProjectProfile>;
  saveProject(name: string, icon: string, directories: ProjectDir[]): Promise<void>;
  usage(): Promise<SessionUsage>;
  plugins(): Promise<TaskOption[]>;
  plan(on: boolean): Promise<void>;
  goal(action: string, objective: string): Promise<GoalState>;
  collaboration(): Promise<CollaborationState>;
  changeCollaboration(agent: string, permission: string, stop: boolean): Promise<void>;
}
