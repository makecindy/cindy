import { readFileSync, writeFileSync } from 'node:fs';
import { expect } from 'vitest';
import { buildPeerAttachmentRef } from '@cindy/device-link';
import type { AgentInputQueuedMessage } from '../../../shared/agentInputQueue.js';

interface RecoveryWait {
  sessionId: string;
  item: AgentInputQueuedMessage;
  batch?: { source: string; followers: AgentInputQueuedMessage[] };
}

export async function expectSeparateAttachmentDevices<T extends RecoveryWait>(
  base: T,
  createStore: () => { save(wait: T): Promise<boolean>; readAll(): T[]; readAllStrict(): T[] },
  file: string,
): Promise<void> {
  const input = (clientId: string, digit: string) => {
    const ticket = `${digit.repeat(8)}-${digit.repeat(4)}-4${digit.repeat(3)}-8${digit.repeat(3)}-${digit.repeat(12)}`;
    const ref = buildPeerAttachmentRef({ ticket, size: 5, sha256: 'a'.repeat(64), mimeType: 'image/png' });
    const plain: AgentInputQueuedMessage = {
      ...base.item, clientId, chatMessage: { ...base.item.chatMessage, clientId },
      files: [{ id: clientId, name: 'a.png', path: ref, url: ref, ext: '.png', size: 5, category: 'image', mimeType: 'image/png' }],
    };
    return { ticket, plain, trusted: { ...plain, directAttachmentDevices: { [ticket]: 'phone' } } };
  };
  const first = input('first', 'c'), second = input('second', 'd');
  const wait = (item: AgentInputQueuedMessage, follower: AgentInputQueuedMessage): T =>
    ({ ...base, item, batch: { source: 'batch', followers: [follower] } });
  const trusted = wait(first.trusted, second.trusted), plain = wait(first.plain, second.plain);
  const devices = { first: { [first.ticket]: 'phone' }, second: { [second.ticket]: 'phone' } };
  const readSaved = () => JSON.parse(readFileSync(file, 'utf8')).waits[base.sessionId];
  const load = (saved: object) => {
    writeFileSync(file, JSON.stringify({ waits: { [base.sessionId]: saved } }));
    return createStore().readAllStrict();
  };

  await createStore().save({ ...trusted, item: { ...first.trusted, directAttachmentDevices: { ...devices.first, unused: 'phone' } } });
  expect(readSaved()).toEqual({ ...plain, attachmentDevices: devices });
  expect(createStore().readAll()).toEqual([trusted]);
  expect(createStore().readAllStrict()).toEqual([trusted]);

  expect(load(trusted)).toEqual([plain]);
  expect(load({ ...trusted, attachmentDevices: { first: devices.first } })).toEqual([wait(first.trusted, second.plain)]);
  for (const damaged of [null, [], 'phone', { first: 'phone' }, { first: { [first.ticket]: 1 } }, { other: devices.first },
    { first: { [second.ticket]: 'phone' } }]) {
    expect(load({ ...plain, attachmentDevices: damaged })).toEqual([plain]);
  }
}
