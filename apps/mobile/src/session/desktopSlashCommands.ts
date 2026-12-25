import { parseGoalCommand } from '@cindy/maker-shared/goal-command';
import { mergeSlashCommands } from '@cindy/maker-shared/composer-palette';
import type { MobileLearnStartRequest, MobileSlashCommand, MobileMakerTransport } from '@/device-link/mobileMakerTransport';
import { composerDocumentProjectedText, normalizeComposerDocument, type ComposerDocument } from './composerDocument';

export function buildMobileSideChatDraft(document: ComposerDocument): ComposerDocument {
  const prefix = /^\s*\/side(?:\s+|$)/.exec(composerDocumentProjectedText(document));
  if (!prefix) return document;
  let remaining = prefix[0].length;
  return normalizeComposerDocument({ version: 1, nodes: document.nodes.map(node => {
    if (!remaining || (node.type !== 'text' && node.type !== 'pasted-text')) return node;
    const removed = Math.min(remaining, node.text.length);
    remaining -= removed;
    return { ...node, text: node.text.slice(removed) };
  }) });
}

export const MOBILE_SUPPORTED_DESKTOP_COMMANDS: ReadonlySet<string> = new Set(['learn', 'goal', 'side']);

export function filterMobileDesktopCommands(
  commands: readonly MobileSlashCommand[],
): MobileSlashCommand[] {
  return commands.filter(
    (command) => command.kind === 'desktop' && MOBILE_SUPPORTED_DESKTOP_COMMANDS.has(command.name),
  );
}

export function mergeMobileSideChatCommand(commands: readonly MobileSlashCommand[], description: string): MobileSlashCommand[] {
  return mergeSlashCommands(
    commands.filter(command => command.kind === 'agent-builtin'),
    commands.filter(command => command.kind === 'agent-skill'),
    [{ name: 'side', kind: 'desktop', description }, ...commands.filter(command => command.kind === 'desktop' && command.name !== 'side')],
  );
}

export interface ParsedDesktopSlashCommand {
  name: string;
  args: string;
}

export function parseMobileDesktopCommand(
  text: string,
  loadedCommands: readonly MobileSlashCommand[] = [],
): ParsedDesktopSlashCommand | null {
  const match = /^\/([a-z][\w-]*)(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (!match || !MOBILE_SUPPORTED_DESKTOP_COMMANDS.has(match[1])) return null;
  const name = match[1];
  const shadowedBySkill = loadedCommands.some(
    (command) => command.kind === 'agent-skill' && command.name.toLowerCase() === name,
  );
  if (shadowedBySkill) return null;
  return { name, args: (match[2] ?? '').trim() };
}

export function buildLearnStartRequest(args: string, sessionId: string): MobileLearnStartRequest {
  const arg = args.trim();
  const hubMatch = /^hub:(?:(market|team):)?([a-z0-9][a-z0-9-]*)\s*/.exec(arg);
  if (hubMatch) {
    return {
      input: arg.slice(hubMatch[0].length).trim(),
      sourceKind: 'hub',
      hubSlug: hubMatch[2],
      hubCatalogScope: (hubMatch[1] as 'market' | 'team' | undefined) ?? 'market',
      originSessionId: sessionId,
    };
  }
  return {
    input: arg,
    sourceKind: arg ? 'freetext' : 'session',
    originSessionId: sessionId,
  };
}

export function buildLearnCardData(
  outcome: { runId: string } | { errorMessage: string },
): Record<string, unknown> {
  if ('runId' in outcome) {
    return { runId: outcome.runId };
  }
  const codeMatch = /^\[([A-Z0-9_]+)\]/.exec(outcome.errorMessage.trim());
  return {
    error: codeMatch?.[1] === 'LEARN_BUSY' ? 'learn-busy' : 'learn-failed',
    detail: outcome.errorMessage,
  };
}

export function mergeMobileGoalCommand(commands: readonly MobileSlashCommand[], description: string): MobileSlashCommand[] {
  return mergeSlashCommands(
    commands.filter(command => command.kind === 'agent-builtin'),
    commands.filter(command => command.kind === 'agent-skill'),
    [{ kind: 'desktop', name: 'goal', description }, ...commands.filter(command => command.kind === 'desktop' && command.name !== 'goal')],
  );
}

export async function executeMobileGoalCommand(args: string, sessionId: string, goal: MobileMakerTransport['goal']) {
  const command = parseGoalCommand(args);
  if (command.action === 'open-dialog') return { command, status: await goal.getStatus(sessionId) };
  if (command.action === 'clear') await goal.clear(sessionId);
  else await goal.set({ sessionId, objective: command.objective });
  const status = await goal.getStatus(sessionId).catch(() => undefined);
  return { command, status };
}
