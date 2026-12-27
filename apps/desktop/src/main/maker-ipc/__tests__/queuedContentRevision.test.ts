import { expect, it } from 'vitest';
import type { AgentInputQueuedMessage } from '../../../shared/agentInputQueue.js';
import { captureQueuedContent, isSameQueuedContent } from '../queuedContentRevision.js';

const item: AgentInputQueuedMessage = {
  clientId: 'image', text: 'Look', persistedContent: 'Look', model: 'gpt-5.4', effort: 'high', permissionMode: 'default',
  workingDir: '/repo', chatMessage: { clientId: 'image', role: 'user', content: 'Look' },
  createOpts: { agentKind: 'codex', workingDir: '/repo', model: 'gpt-5.4', permissionMode: 'default' },
  files: [{ id: 'image', name: 'a.png', path: '/a.png', ext: '.png', size: 5, category: 'image', mimeType: 'image/png' }],
};

it.each([
  ['nothing changed', {}, true],
  ['only the folder changed', { workingDir: '/other' }, true],
  ['the text changed', { text: 'Look here' }, false],
  ['the saved content changed', { persistedContent: 'Look here' }, false],
  ['the attachments changed', { files: [] }, false],
  ['a file mention changed', { mentions: [{ type: 'file' as const, name: 'a', path: '/other' }] }, false],
  ['a task reference changed', { sessionRefs: [{ sessionId: 'other' }] }, false],
  ['the device of a task reference changed', { sessionRefDevices: { other: 'laptop' } }, false],
])('compares queued content when %s', (_name, change, same) => {
  expect(isSameQueuedContent(captureQueuedContent(item), { ...item, ...change })).toBe(same);
});
