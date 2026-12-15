import { detectComposerTrigger as detectTextTrigger, type ComposerTrigger } from '@cindy/maker-shared/composer-palette';
import type { ComposerDocument } from './composerDocument';
import type { RemoteSession } from './types';

export * from '@cindy/maker-shared/composer-palette';

export function detectComposerTrigger(text: string, document?: ComposerDocument): ComposerTrigger {
  const trigger = detectTextTrigger(text);
  if (!document || trigger.kind === 'none') return trigger;
  let remaining = text.length - trigger.from;
  for (let index = document.nodes.length - 1; index >= 0 && remaining > 0; index -= 1) {
    const node = document.nodes[index];
    if (node.type === 'quote') continue;
    if (node.type !== 'text') return { kind: 'none' };
    remaining -= node.text.length;
  }
  return remaining > 0 ? { kind: 'none' } : trigger;
}

export function agentKindForSession(session: Pick<RemoteSession, 'agentKind'>): 'claude-code' | 'codex' | 'pi' {
  return session.agentKind === 'codex' || session.agentKind === 'pi' ? session.agentKind : 'claude-code';
}
