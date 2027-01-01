import { describe, expect, it } from 'vitest';
import { createNavRailDbRowFolder, NAV_RAIL_EXCERPT_MAX_CHARS } from '../messageNavIndex';

describe('indexed navigation excerpts for unloaded messages', () => {
  const verdict = '{"goal_status":"done"}';
  const long = 'x'.repeat(NAV_RAIL_EXCERPT_MAX_CHARS - 5);

  it.each([
    ['short answer', 'done\n' + verdict, 'done'],
    ['cut inside the verdict', long + '\n' + verdict, long],
    ['fenced setup', 'ready\n```json\n{"goal_setup":true}\n```', 'ready'],
    ['inline example', 'before ' + verdict + ' after', 'before ' + verdict + ' after'],
  ])('preserves the prompt and visible text for %s', (_, answer, expected) => {
    const folder = createNavRailDbRowFolder();
    const row = { sessionId: 's', agentMeta: null, createdAt: 1 };
    folder.push({ ...row, clientId: 'u', role: 'user', content: JSON.stringify(verdict) });
    folder.push({ ...row, clientId: 'a', role: 'assistant', content: JSON.stringify(answer) });
    expect(folder.snapshot()).toMatchObject([{ preview: verdict, answerExcerpt: expected }]);
  });
});
