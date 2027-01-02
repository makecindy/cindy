import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp/cindy-steer-direct-image' }, BrowserWindow: { getAllWindows: () => [] } }));
vi.mock('../../logger.js', () => ({
  createLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

import { buildPeerAttachmentRef } from '@cindy/device-link';
import type { AgentInputQueuedMessage } from '../../../shared/agentInputQueue.js';
import { createPeerAttachmentStore } from '../../device-link/peerAttachmentStoreCore.js';
import { createRemoteAttachmentCore, isRemoteAttachmentRef, parseRemoteAttachmentRef } from '../../device-link/remoteAttachmentCore.js';
import { AgentInputCoordinator } from '../agent-input-coordinator.desktop.js';
import { createMakerSteerTransaction, type MakerSteerTransactionDeps } from '../makerSteerTransaction.js';
import { createAttachmentNormalizer } from '../normalizeAttachments.js';
import { createWireNoteMemory } from '../wireNoteMemory.js';
import { createInputEnqueueHarness, createInputSteerHarness } from './inputEnqueueHarness.js';

const SID = 'task';
const IMAGE = Buffer.from('image');
const metadata = { size: IMAGE.length, sha256: createHash('sha256').update(IMAGE).digest('hex'), mimeType: 'image/png' };
let root = '';

beforeEach(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-steer-direct-')); });
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

async function setup(uploader: string, controller?: string) {
  const inbox = createPeerAttachmentStore(() => ({ root: path.join(root, 'inbox'), current: () => true }));
  const { ticket } = await inbox.handlePeerAttachment(uploader, { op: 'begin', ...metadata }) as { ticket: string };
  await inbox.handlePeerAttachment(uploader, { op: 'write', ticket, offset: 0, data: IMAGE.toString('base64') });
  await inbox.handlePeerAttachment(uploader, { op: 'finish', ticket });
  const ref = buildPeerAttachmentRef({ ticket, ...metadata });
  const normalizer = createAttachmentNormalizer({
    getTempDir: () => root,
    imageCacheStore: {} as never, cindyMediaBlobStore: {} as never, cindyMediaLedger: {} as never,
    ingestMedia: (async () => { throw new Error('unused media store'); }) as never,
    isRemoteAttachmentRef, parseRemoteAttachmentRef,
    materializeRemoteAttachment: (parsed, destination, integrity, peer) => createRemoteAttachmentCore({
      downloadToFile: async () => { throw new Error('unused relay'); },
      copyPeerAttachment: (peerRef, target, device) => inbox.copyPeerAttachment(peerRef, target, device ?? controller),
    })(parsed, destination, integrity, undefined, peer),
    removeRemote: async () => undefined,
  });
  normalizer.configureTempAttachmentOwner({ instanceId: 'steer-direct-image', processId: process.pid });
  const received: string[] = [];
  const session = {
    id: SID, agentKind: 'claude-code', capabilities: { sameTurnSteer: { supported: true } },
    isTurnRunning: () => true, getTurnGeneration: () => 1,
    steer: async (message: { content: Array<{ type: string; path?: string }> }) => {
      for (const block of message.content) {
        if (block.type === 'image') received.push(await fs.readFile(block.path!, 'utf8'));
      }
    },
  };
  const coordinator = new AgentInputCoordinator({
    sendToAgent: async () => ({ kind: 'session-dispatch', source: 'test', dispatched: true }),
    steerToAgent: createMakerSteerTransaction({
      maker: { getSession: () => session as never, getSessionMeta: async () => ({ title: 't' }) },
      assertInputAllowed: async () => undefined,
      assertInputCurrent: () => undefined,
      prepareUserMessageForAgent: ((id: string, message: unknown, ...[, replay, peer]: ['steer', undefined?, string?]) =>
        normalizer.normalizeUserMessage(id, message as never, replay, peer)) as MakerSteerTransactionDeps['prepareUserMessageForAgent'],
      readReplyQuoteNote: async () => null,
      readAutoReviewHistory: async () => [],
      readSessionSource: async () => null,
      getHostSourceDevice: () => undefined,
      getResolvedMainLocale: () => 'zh-CN',
      getMainClassicalStyle: () => 'plain',
      wireNoteMemory: createWireNoteMemory(),
      inputHandoffSteerNote: () => null,
      inputHandoffNoteDelivered: () => undefined,
      mcpAppModelContext: async () => ({ text: '', assertCurrent: async () => {}, consume: () => {} }),
      publishUiSessionIntervention: () => undefined,
      log: { info: () => undefined, warn: () => undefined, debug: () => undefined },
    }),
    abortSession: async () => undefined,
    isTurnRunning: () => true,
    closeSessionForRebuild: async () => undefined,
    hasPendingInteraction: () => false,
    getAgentKind: () => 'claude-code',
    getSdkSessionId: async () => undefined,
    createUserMessage: (async (_id: string, row: { clientId: string }) => ({ id: row.clientId })) as never,
    touchUserSend: (async () => undefined) as never,
    emitProjection: () => undefined,
  });
  const images = [{ url: ref, mimeType: 'image/png' }];
  await createInputEnqueueHarness(coordinator, { mobile: true, controllerDeviceId: 'phone' }).enqueue({}, SID, {
    clientId: 'queued', text: 'Look', persistedContent: JSON.stringify({ text: 'Look', images }),
    model: 'claude-sonnet-4-6', effort: 'medium', permissionMode: 'default', workingDir: root, durableDelivery: true,
    files: [{ id: 'image', name: 'a.png', path: ref, url: ref, ext: '.png', size: IMAGE.length, category: 'image', mimeType: 'image/png' }],
    chatMessage: { clientId: 'queued', role: 'user', content: 'Look', images },
    createOpts: { agentKind: 'claude-code', workingDir: root, model: 'claude-sonnet-4-6' },
  } as unknown as AgentInputQueuedMessage);
  const queue = () => coordinator.getProjection(SID).pendingQueue;
  expect(queue()).toHaveLength(1);
  const { steer } = createInputSteerHarness(coordinator, { remote: controller !== undefined });
  return { received, queue, steer: () => steer({}, SID, queue()[0]!, { removeFromQueue: true }) };
}

it.each([
  ['this computer', undefined],
  ['the uploading phone', 'phone'],
  ['another device', 'tablet'],
] as const)('delivers the phone image when the queued message is steered from %s', async (_name, controller) => {
  const task = await setup('phone', controller);
  expect(await task.steer()).toBe(true);
  expect(task.received).toEqual(['image']);
  expect(task.queue()).toEqual([]);
});

it('still refuses an image that a different device uploaded', async () => {
  const task = await setup('tablet');
  expect(await task.steer()).toBe(false);
  expect(task.received).toEqual([]);
  expect(task.queue().map(item => item.clientId)).toEqual(['queued']);
});
