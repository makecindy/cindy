import { randomUUID } from 'node:crypto';
import { landedModelChoice, parseSessionModelChoice, type SessionModelChoice, type SessionModelChoiceCommit } from '../../../localDb/sessionModelChoice.js';

export function testModelChoiceStore(scopeKey: () => string) {
  const choices = new Map<string, string>();
  const key = (sessionId: string) => `${scopeKey()}:${sessionId}`;
  return {
    scopeKey,
    land(sessionId: string, commit: SessionModelChoiceCommit) {
      if (choices.get(key(sessionId)) !== commit.expected) throw new Error('choice changed');
      choices.set(key(sessionId), landedModelChoice(commit));
    },
    async read(sessionId: string) {
      return parseSessionModelChoice(choices.get(key(sessionId)) ?? null);
    },
    async write(sessionId: string, choice: SessionModelChoice, expected?: string | null) {
      if (expected !== undefined && (choices.get(key(sessionId)) ?? null) !== expected) throw new Error('choice changed');
      const raw = JSON.stringify({ schema: 1, revision: randomUUID(), ...choice });
      choices.set(key(sessionId), raw);
      return raw;
    },
    async clear(sessionId: string, expected: string) {
      return choices.get(key(sessionId)) === expected && choices.delete(key(sessionId));
    },
  };
}
