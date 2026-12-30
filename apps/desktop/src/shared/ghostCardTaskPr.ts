import { readGhostCardSupersededBy } from '@cindy/maker-shared/ghost-card-form';
import type { PrStatusKind } from '@cindy/maker-shared';
import { isGhostCardCopyLinkAllowed, type InstalledGhost } from './ghost.js';
import { installedGhostStoragePart } from './pluginIdentity.js';

export const TASK_PR_BATCH_SIZE = 100;
export const TASK_PR_MARKER = '<a data-ghost-task-pr="';

export interface TaskPrQuery {
  taskPrSessionIds: string[];
}

export function taskPrPlugins(ghosts: readonly InstalledGhost[]): [string, string][] {
  return ghosts.filter(ghost => ghost.enabled && ghost.approval?.state === 'approved' && ghost.manifest.card?.externalLinks)
    .map(ghost => [installedGhostStoragePart(ghost), ghost.manifest.name]);
}

export interface PluginTaskPr {
  sessionId: string;
  ghostId: string;
  callId: string;
  updatedAt: number;
  number: number;
  status: PrStatusKind;
  url: string;
}

export function parseTaskPr(value: string, url: string) {
  const match = /^([1-9]\d{0,8}):(open|draft|closed|merged)$/.exec(value);
  if (!match || !isGhostCardCopyLinkAllowed(url) || url.includes('\\')) return null;
  const parsed = new URL(url);
  if (parsed.username || parsed.password) return null;
  return { number: Number(match[1]), status: match[2] as PrStatusKind, url };
}

export function readTaskPr(html: string) {
  if (!html.includes(TASK_PR_MARKER) || readGhostCardSupersededBy(html)) return null;
  const match = /<a data-ghost-task-pr="([^"]+)" data-ghost-link="([^"]+)"/.exec(html);
  if (!match) return null;
  const url = match[2].replaceAll('&quot;', '"').replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>').replaceAll('&amp;', '&');
  return parseTaskPr(match[1], url);
}
