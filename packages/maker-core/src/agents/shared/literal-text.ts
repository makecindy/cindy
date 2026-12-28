import { matchEngineKind, type EngineKind, type UserMessage } from '../../types/common.js';
import { TurnDispatchRejectedError } from '../base-agent.js';

export const LITERAL_SLASH_TEXT_PREFIX = '[Literal user text; not a slash command]';

export type LiteralTextStrategy =
  | 'claude-code-prefix'
  | 'codex-skip-skill'
  | 'pi-escape-leading-slash'
  | 'acp-fail-closed';

export function resolveLiteralTextStrategy(agentKind: EngineKind): LiteralTextStrategy {
  return matchEngineKind(agentKind, {
    'claude-code': () => 'claude-code-prefix',
    codex: () => 'codex-skip-skill',
    pi: () => 'pi-escape-leading-slash',
    acp: () => 'acp-fail-closed',
  });
}

export function supportsLiteralLeadingSlash(agentKind: EngineKind): boolean {
  return matchEngineKind(agentKind, {
    'claude-code': () => true,
    codex: () => true,
    pi: () => true,
    acp: () => false,
  });
}

export function hasLeadingSlashUserContent(content: UserMessage['content'] | undefined): boolean {
  if (typeof content === 'string') return content.trimStart().startsWith('/');
  if (!Array.isArray(content)) return false;
  for (const block of content) {
    if (block.type === 'text' && block.text.trim().length > 0) {
      return block.text.trimStart().startsWith('/');
    }
  }
  return false;
}

export function neutralizeLiteralSlashText(text: string): string {
  if (!text.trimStart().startsWith('/')) return text;
  return `${LITERAL_SLASH_TEXT_PREFIX}\n\n${text}`;
}

export function assertLiteralTextSupportedForEngine(
  agentKind: EngineKind,
  content: UserMessage['content'],
  sourceContent?: UserMessage['content'],
): void {
  if (supportsLiteralLeadingSlash(agentKind)) return;
  if (hasLeadingSlashUserContent(sourceContent) || hasLeadingSlashUserContent(content)) {
    throw new TurnDispatchRejectedError(
      'Plugin engines cannot guarantee literal delivery for slash-prefixed text.',
    );
  }
}
