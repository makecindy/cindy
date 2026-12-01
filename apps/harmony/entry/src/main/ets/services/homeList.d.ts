import type { Companion, Row } from './workspace';
export interface HomeGroup { key: string; kind: string; head: Row; rows: Row[]; buddies?: Companion[]; total: number }
export function groupHomeRows(rows: Row[], groupProjects: boolean, flat: boolean, searching: boolean, deviceOrder?: string[], collapsed?: string[]): HomeGroup[];
export function matchingCompanions(rows: Companion[], query: string, scope: string): Companion[];

export interface HomeDisplay {
  layout:string; inbox:boolean; projectOrder:string; manual:string[]; projects:string[]; engines:string[]; days:number;
  fields:string[]; hideAutomation:boolean; hideBuddies:boolean; priority:boolean;
}
export function readHomeDisplay(raw?:string): HomeDisplay;
export function matchesHomeDisplay(row:Row, opts:HomeDisplay, now:number):boolean;
export function orderHomeGroups(groups:HomeGroup[], manual:string[]):HomeGroup[];
export function inboxGroups(rows:Row[], now:number, buddies?:Companion[]):HomeGroup[];
export function compareHomePriority(a:Row,b:Row):number;

export function buddySidebarTime(timestamp:number, localize:(resource:string,count:number)=>string):string;
