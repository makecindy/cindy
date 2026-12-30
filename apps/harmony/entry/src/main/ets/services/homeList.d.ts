import type { AutomationGroup, Companion, Row, ViewState } from './workspace';
export interface HomeDirectoryState {
  homeGuide?: ViewState['homeGuide']; companionGuide?: ViewState['homeGuide']; directoryStatus?: ViewState['directoryStatus'] | 'offline';
  account: string; devices: Row[]; device: string; relay: string; linked: boolean; liveHosts: string[];
  tasks: Map<string, Row>; homeDisplay?: HomeDisplay; homeIndex?: Row[]; companions?: Companion[]; companionsCollapsed: boolean;
  showCollapsedCompanionAvatars: boolean; companionError?: boolean; networkUnavailable?: boolean;
  connectionIssue?: string; manualUnsyncedHosts?: string[]; sharing: boolean; canCreateBuddy: boolean;
}
export interface HomeTaskSwipe { leading: 'pin' | 'unpin' | ''; trailing: 'archive' | 'restore' }
export function homeTaskKey(task: Row): string;
export function homeTaskAccessible(item: Row, state: HomeDirectoryState | ViewState): boolean;
export function homeDirectoryState(state: ViewState, previous?: HomeDirectoryState, visible?: boolean): HomeDirectoryState;
export function homeTaskSwipe(item: Row, directory: HomeDirectoryState | ViewState, pickingShareTarget: boolean): HomeTaskSwipe | undefined;
export interface HomeGroupHead extends Row { allowProjectMute?: boolean }
export interface HomeGroup { key: string; kind: string; head: HomeGroupHead; rows: Row[]; total: number; hiddenCount?: number }
export interface AutomationCollapseView { rows: Row[]; hiddenCount: number; total: number }
export function groupHomeRows(rows: Row[], groupProjects: boolean, flat: boolean, searching: boolean, deviceOrder?: string[], collapsed?: string[], foldAutomations?: boolean): HomeGroup[];
export function matchingCompanions(rows: Companion[], query: string, scope?: string): Companion[];
export function formatDeviceLabel(item: Row, devices: Row[], locale: string): string;
export function automationPreviewText(group: AutomationGroup, locale: string, now?: number): string;
export function automationViewAllText(count: number, locale: string): string;
export function collapseAutomationChildren(items: Row[], nowMs?: number): AutomationCollapseView;

export interface HomeDisplay {
  layout:string; inbox:boolean; projectOrder:string; manual:string[]; projects:string[]; engines:string[]; days:number;
  fields:string[]; hideAutomation:boolean; hideBuddies:boolean; priority:boolean;
}
export function readHomeDisplay(raw?:string): HomeDisplay;
export function matchesHomeDisplay(row:Row, opts:HomeDisplay, now:number):boolean;
export function orderHomeGroups(groups:HomeGroup[], manual:string[]):HomeGroup[];
export function scheduleInboxRefresh(rows:Row[], now:number, refresh:()=>void):number;
export function inboxGroups(rows:Row[], now:number):HomeGroup[];
export function sortHomeRows(rows:Row[], byCreated:boolean, byPriority:boolean):Row[];

export function buddySidebarTime(timestamp:number, localize:(resource:string,count:number)=>string):string;
