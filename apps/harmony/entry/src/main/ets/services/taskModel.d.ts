export function workElapsed(milliseconds: number): string;
export interface ThinkingToken { kind: string; value: string }
export function tokenizeThinkingText(value: string): ThinkingToken[];
export interface MessageBlock { kind: string; text: string; rows?: string[][]; spans?: MessageSpan[]; cellSpans?: MessageSpan[][][]; complete?: boolean; key?: number }
export interface MessageSpan { text: string; url?: string; bold?: boolean; code?: boolean; mention?: boolean; memberId?: string }
export interface UserMessageCollapseInfo { collapsible: boolean; maxLines: number }
export function messageBlocks(text: string, components?: boolean): MessageBlock[];
export function messageFileTarget(url: string, workdir: string): import('./workspace').TaskFileEntry | undefined;
export function messageSpans(text: string, files?: boolean): MessageSpan[];
export function redactErrorDetails(text: string): string;
export function userMessageCollapseInfo(text: string, automation?: boolean): UserMessageCollapseInfo;
