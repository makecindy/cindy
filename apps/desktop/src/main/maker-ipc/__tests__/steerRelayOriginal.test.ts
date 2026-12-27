import { promises as fs, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ScriptTarget, transpileModule } from 'typescript';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp/cindy-steer-relay-original' }, BrowserWindow: { getAllWindows: () => [] } }));
vi.mock('../../logger.js', () => ({
  createLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

import { buildAttachmentOssRef, buildLegacyAttachmentOssRef } from '../../../shared/attachmentOssRef.js';
import type { AgentInputQueuedMessage } from '../../../shared/agentInputQueue.js';
import { isRemoteAttachmentRef, parseRemoteAttachmentRef } from '../../device-link/remoteAttachmentCore.js';
import { AgentInputCoordinator } from '../agent-input-coordinator.desktop.js';
import { createMakerSteerTransaction, type MakerSteerTransactionDeps } from '../makerSteerTransaction.js';
import { createAttachmentNormalizer } from '../normalizeAttachments.js';
import { createWireNoteMemory } from '../wireNoteMemory.js';

const register = readFileSync(new URL('../register.ts', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const prepareStart = register.indexOf('async function prepareUserMessageForAgent(');
const prepareSource = register.slice(prepareStart, register.indexOf('\n}\n', prepareStart) + 3);
const steerStart = register.indexOf('createMakerSteerTransaction({');
const wiringStart = register.indexOf('    prepareUserMessageForAgent: ', steerStart);
const wiringSource = register.slice(wiringStart, register.indexOf('    readReplyQuoteNote:', wiringStart));
const compiledPrepare = transpileModule(
  `${prepareSource}\nreturn ({ ${wiringSource} }).prepareUserMessageForAgent;`,
  { compilerOptions: { target: ScriptTarget.ES2022 } },
).outputText;

const SID = 'task';
const KEY = 'relay/a.png';
let root = '';

beforeEach(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-steer-relay-')); });
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

function phoneMessage(ref: string): AgentInputQueuedMessage {
  const image = { path: ref, url: ref, ext: '.png', size: 5, category: 'image', mimeType: 'image/png' };
  const images = [{ url: ref, mimeType: 'image/png' }];
  return {
    clientId: 'queued', text: 'Look', persistedContent: JSON.stringify({ text: 'Look', images }),
    model: 'claude-sonnet-4-6', effort: 'medium', permissionMode: 'default', workingDir: '/workspace', durableDelivery: true,
    files: [{ ...image, id: 'first', name: 'a.png' }, { ...image, id: 'second', name: 'b.png' }],
    chatMessage: { clientId: 'queued', role: 'user', content: 'Look', images },
    createOpts: { agentKind: 'claude-code', workingDir: '/workspace', model: 'claude-sonnet-4-6' },
  } as AgentInputQueuedMessage;
}

function setup(ref: string, steerEngine: (signal: AbortSignal) => Promise<void>, options: {
  afterDownload?: (task: { stopTurn: () => void }) => void;
  download?: () => Promise<void>;
  removeFails?: boolean;
} = {}) {
  const relay = new Set([KEY]);
  const removed: string[] = [];
  const sent: unknown[] = [];
  let running = true;
  const stopTurn = () => { running = false; };
  const normalizer = createAttachmentNormalizer({
    getTempDir: () => root,
    imageCacheStore: {} as never,
    cindyMediaBlobStore: {} as never,
    cindyMediaLedger: {} as never,
    ingestMedia: (async () => { throw new Error('unused media store'); }) as never,
    isRemoteAttachmentRef,
    parseRemoteAttachmentRef,
    materializeRemoteAttachment: async (_ref, destination) => {
      await options.download?.();
      if (!relay.has(KEY)) throw Object.assign(new Error('gone'), { code: 'OSS_DOWNLOAD_FAILED', status: 404 });
      await fs.writeFile(destination, 'image');
      options.afterDownload?.({ stopTurn });
    },
    removeRemote: async (key: string) => {
      removed.push(key);
      if (options.removeFails) throw new Error('relay unavailable');
      relay.delete(key);
    },
  });
  normalizer.configureTempAttachmentOwner({ instanceId: 'steer-relay-test', processId: process.pid });
  const prepareUserMessageForAgent = new Function('normalizeUserMessage', 'imageCacheStore', 'log', compiledPrepare)(
    normalizer.normalizeUserMessage, { collectSessionImageUrls: () => [] }, { warn: () => undefined },
  ) as MakerSteerTransactionDeps['prepareUserMessageForAgent'];
  const originalDuringSteer: boolean[] = [];
  const session = {
    id: SID, agentKind: 'claude-code', capabilities: { sameTurnSteer: { supported: true } },
    isTurnRunning: () => running, getTurnGeneration: () => 1,
    steer: vi.fn(async (_message: unknown, opts: { signal: AbortSignal; onProviderDispatch?: () => void }) => {
      originalDuringSteer.push(relay.has(KEY));
      opts.onProviderDispatch?.();
      await steerEngine(opts.signal);
    }),
  };
  const steerToAgent = createMakerSteerTransaction({
    maker: { getSession: () => session as never, getSessionMeta: async () => ({ title: 't' }) },
    assertInputAllowed: async () => undefined,
    assertInputCurrent: () => undefined,
    prepareUserMessageForAgent,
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
  });
  const coordinator = new AgentInputCoordinator({
    sendToAgent: async (id, message, _createOpts, opts) => {
      const normalized = await normalizer.normalizeUserMessage(id, message as never);
      opts.persistUserMessage?.onPersisting?.();
      await opts.persistUserMessage?.onPersisted?.();
      sent.push(normalized);
      running = true;
      return { kind: 'session-dispatch', source: 'test', dispatched: true };
    },
    steerToAgent,
    abortSession: async () => undefined,
    isTurnRunning: () => running,
    closeSessionForRebuild: async () => undefined,
    hasPendingInteraction: () => false,
    getAgentKind: () => 'claude-code',
    getSdkSessionId: async () => undefined,
    createUserMessage: (async (_id: string, row: { clientId: string }) => ({ id: row.clientId })) as never,
    touchUserSend: (async () => undefined) as never,
    emitProjection: () => undefined,
  });
  const queue = () => coordinator.getProjection(SID).pendingQueue.map(item => item.clientId);
  return {
    coordinator, session, relay, removed, sent, queue, originalDuringSteer,
    enqueue: () => { coordinator.enqueue(SID, phoneMessage(ref)); expect(queue()).toEqual(['queued']); },
    steer: () => coordinator.steer(SID, coordinator.getProjection(SID).pendingQueue[0]!, { removeFromQueue: true }),
  };
}

const checked = buildAttachmentOssRef({
  ossKey: KEY, mimeType: 'image/png', originalName: 'a.png', size: 5, sha256: 'a'.repeat(64),
});
const relays = [
  ['checked relay', checked],
  ['older relay', buildLegacyAttachmentOssRef({ ossKey: KEY, mimeType: 'image/png', originalName: 'a.png' })],
] as const;
const imageBlocks = (message: unknown) =>
  ((message as { content: Array<{ type: string }> }).content).filter(block => block.type === 'image');

it.each(relays)('sends the image as a normal message when the turn ends right after the steer download (%s)', async (_label, ref) => {
  const h = setup(ref, async () => undefined, { afterDownload: ({ stopTurn }) => stopTurn() });
  h.enqueue();
  await h.steer();
  await vi.waitFor(() => expect(h.sent).toHaveLength(1));
  expect(h.session.steer).not.toHaveBeenCalled();
  expect(imageBlocks(h.sent[0])).toHaveLength(2);
  expect(h.queue()).toEqual([]);
});

it.each(relays)('deletes the relay original once, only after the engine accepts the steer (%s)', async (_label, ref) => {
  const h = setup(ref, async () => undefined);
  h.enqueue();
  await expect(h.steer()).resolves.toBe(true);
  expect(h.originalDuringSteer).toEqual([true]);
  expect(imageBlocks(h.session.steer.mock.calls[0]![0])).toHaveLength(2);
  expect(h.removed).toEqual([KEY]);
  expect(h.queue()).toEqual([]);
});

it.each([
  ['rejected', 'pi steer rejected: busy'],
  ['unconfirmed', 'Codex turn/steer did not acknowledge within 30000ms'],
  ['turn changed', '[STALE_TURN] Session task changed before steer delivery'],
])('keeps the relay original and the queued message when the steer is %s', async (_label, message) => {
  const h = setup(checked, async () => { throw new Error(message); });
  h.enqueue();
  await expect(h.steer()).resolves.toBe(false);
  expect(h.removed).toEqual([]);
  expect(h.queue()).toEqual(['queued']);
});

it('keeps the relay original when the user stops while the steer is waiting', async () => {
  const h = setup(checked, signal => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(new Error('Steer cancelled before acceptance')), { once: true });
  }));
  h.enqueue();
  const steering = h.steer();
  await vi.waitFor(() => expect(h.session.steer).toHaveBeenCalledOnce());
  h.coordinator.stop(SID, { keepQueue: true, pauseQueue: true });
  await expect(steering).resolves.toBe(false);
  expect(h.removed).toEqual([]);
  expect(h.queue()).toEqual(['queued']);
});

it('still reports the steer as delivered when deleting the relay original fails', async () => {
  const h = setup(checked, async () => undefined, { removeFails: true });
  h.enqueue();
  await expect(h.steer()).resolves.toBe(true);
  expect(h.removed).toEqual([KEY]);
  expect(h.queue()).toEqual([]);
});

it('deletes a relay original that fails its integrity check without waiting for the steer', async () => {
  const h = setup(checked, async () => undefined, {
    download: async () => { throw Object.assign(new Error('mismatch'), { name: 'AttachmentIntegrityError' }); },
  });
  h.enqueue();
  await expect(h.steer()).resolves.toBe(false);
  expect(h.session.steer).not.toHaveBeenCalled();
  expect(h.removed).toEqual([KEY]);
});
