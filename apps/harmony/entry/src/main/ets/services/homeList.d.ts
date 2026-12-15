import type { AutomationGroup, Companion, Row } from './workspace';
export interface HomeGroup { key: string; kind: string; head: Row; rows: Row[]; total: number; hiddenCount?: number }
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
export function inboxGroups(rows:Row[], now:number):HomeGroup[];
export function sortHomeRows(rows:Row[], byCreated:boolean, byPriority:boolean):Row[];

export function buddySidebarTime(timestamp:number, localize:(resource:string,count:number)=>string):string;
