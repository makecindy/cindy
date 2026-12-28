import { readFileSync, promises as fs } from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { ScriptTarget, transpileModule } from 'typescript';
import { expect, it, onTestFinished, vi } from 'vitest';
import { AgentInputCoordinator } from '../agent-input-coordinator.desktop.js';
import { MAKER_INVOKE } from '../channels.js';
import { createInputEnqueueHarness } from './inputEnqueueHarness.js';
import { readQueueMerge } from '../inputQueueEditCore.js';
import { createAttachmentNormalizer } from '../normalizeAttachments.js';
import { QueuedAttachmentOwnershipRegistry } from '../queuedAttachmentOwnership.js';
import { stampTrustedDesktopQueuedOrigin, stampTrustedDeviceLinkQueuedOrigin } from '../makerSendTransaction.js';
import { stampMobileClientOrigin } from '../mobileClientPromptNote.js';
import { createImageCacheStore } from '../../imageCacheStore.js';
import { createBlobStore } from '../../cindy-media/blobStore.js';
import { isRemoteAttachmentRef, parseRemoteAttachmentRef } from '../../device-link/remoteAttachment.js';
import { createRemoteAttachmentCore } from '../../device-link/remoteAttachmentCore.js';
import { buildAttachmentOssRef } from '../../../shared/attachmentOssRef.js';
import { throwIpcError } from '../../utils/ipcValidate.js';
import type { AgentInputProjection, AgentInputQueuedMessage } from '../../../shared/agentInputQueue.js';

const source = readFileSync(new URL('../register.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const segment = (start: string, end: string, after = start) => {
  const from = source.indexOf(start);
  const to = source.indexOf(end, source.indexOf(after, from));
  if (from < 0 || to < from) throw new Error('Missing queue wiring: ' + start);
  return source.slice(from, to);
};
const compiled = transpileModule([
  segment('  const queuedAttachmentOwnership = new QueuedAttachmentOwnershipRegistry(', '  const abortInputSession = '),
  segment('  function readQueuedEditorProvenance(', '\n  );', '    MAKER_INVOKE.INPUT_MERGE,'),
  '\n  );',
].join('\n'), { compilerOptions: { target: ScriptTarget.ES2022 } }).outputText;

const sid = 'session';
const kinds = {
  image: { name: 'a.png', ext: '.png', mimeType: 'image/png' },
  file: { name: 'a.txt', ext: '.txt', mimeType: 'text/plain' },
} as const;
type Kind = keyof typeof kinds;

async function setup() {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-merge-edited-')));
  onTestFinished(() => fs.rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const relay = new Map<string, Buffer>();
  const blobs = createBlobStore({ getUserDataDir: () => root });
  const cache = createImageCacheStore(() => root);
  let stored = 0;
  const normalizer = createAttachmentNormalizer({
    getTempDir: () => root,
    getTaskLocation: async () => 'local',
    imageCacheStore: cache,
    cindyMediaBlobStore: blobs,
    cindyMediaLedger: { removeRefById: async () => {} } as never,
    ingestMedia: (async ({ filePath }: { filePath: string }) => {
      const url = `cindy-media://blobs/${String(++stored).padStart(64, '0')}.png`;
      const target = blobs.resolveSafe(url).absPath;
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.copyFile(filePath, target);
      return { url, refIds: [`copy-${stored}`] };
    }) as never,
    isRemoteAttachmentRef,
    parseRemoteAttachmentRef,
    materializeRemoteAttachment: (parsed, destination, integrity, peer) => createRemoteAttachmentCore({
      copyPeerAttachment: async () => { throw new Error('unexpected direct download'); },
      downloadToFile: async (key, target) => {
        const data = relay.get(key);
        if (!data) throw new Error('relay file is gone');
        await fs.writeFile(target, data);
      },
    })(parsed, destination, integrity, undefined, peer),
    removeRemote: async (key: string) => { relay.delete(key); },
  });
  const sent: Array<{ text: string; attachments: string[]; saved: string }> = [];
  let busy = true;
  const queue = new AgentInputCoordinator({
    sendToAgent: async (id, message, _createOpts, sendOpts) => {
      const ready = await normalizer.materializeDirectSendOssAttachments(id, message, sendOpts);
      const { content } = ready.message as { content: Array<{ type: string; text?: string; path?: string }> };
      const attachments = content.filter(block => block.type !== 'text').map(block => String(block.path));
      sent.push({
        text: content.map(block => block.text ?? '').join(''),
        attachments: await Promise.all(attachments.map(file => fs.readFile(
          file.startsWith('cindy-media:') ? blobs.resolveSafe(file).absPath
            : file.startsWith('xdt-image:') ? cache.resolveSafe(file).absPath : file, 'utf8'))),
        saved: String((ready.sendOpts as { persistUserMessage: { content: string } }).persistUserMessage.content),
      });
      busy = true;
      return { kind: 'session-dispatch', source: 'test', dispatched: true };
    },
    steerToAgent: async () => {}, abortSession: async () => {}, isTurnRunning: () => busy, closeSessionForRebuild: async () => {},
    hasPendingInteraction: () => false, getAgentKind: () => 'codex', getSdkSessionId: async () => undefined,
    createUserMessage: (async () => ({ id: 'row' })) as never, touchUserSend: async () => {}, emitProjection: () => {},
    persistQueueSnapshot: async () => {}, awaitQueuePersistence: async () => {},
  });
  const phone = { deviceId: 'phone', name: 'Phone', platform: 'android' };
  const message = (clientId: string, text: string, kind?: Kind): AgentInputQueuedMessage => {
    const data = Buffer.from(clientId);
    const key = `relay/${clientId}`;
    const ref = kind && buildAttachmentOssRef({
      ossKey: key, originalName: kinds[kind].name, mimeType: kinds[kind].mimeType,
      size: data.length, sha256: createHash('sha256').update(data).digest('hex'),
    });
    if (ref && !relay.has(key)) relay.set(key, data);
    const shown = {
      ...(kind === 'image' ? { images: [{ url: ref, mimeType: 'image/png', originalName: 'a.png' }] } : {}),
      ...(kind === 'file' ? { files: [{ name: 'a.txt', path: ref }] } : {}),
    };
    return {
      clientId, text, persistedContent: JSON.stringify({ text, ...shown }),
      workingDir: '/repo', model: 'model', effort: 'medium', permissionMode: 'default', durableDelivery: true,
      ...(kind ? { files: [{ id: clientId, ...kinds[kind], path: ref, url: ref, size: data.length, category: kind === 'image' ? 'image' : 'text' }] } : {}),
      chatMessage: { clientId, content: text, role: 'user', ...shown, createdAt: new Date(0).toISOString() },
      createOpts: { agentKind: 'codex', model: 'model', workingDir: '/repo' },
    } as unknown as AgentInputQueuedMessage;
  };
  type Handler = (event: object, id: string, ...args: unknown[]) => Promise<AgentInputProjection>;
  const handlers = new Map<string, Handler>();
  const same = <T>(value: T): T => value;
  const noop = () => undefined;
  const bindings = {
    MAKER_INVOKE, QueuedAttachmentOwnershipRegistry, readQueueMerge,
    ipcMain: { handle: (channel: string, handler: Handler) => handlers.set(channel, handler) },
    log: { warn: noop },
    inputCoordinator: queue,
    awaitQueuedSnapshotWrite: async () => {},
    isDeviceLinkInvoke: () => true,
    isMobileControllerInvoke: () => true,
    readDeviceLinkInvokeSourceDevice: () => phone,
    getDeviceLinkInvokeContext: () => ({ controllerDeviceId: phone.deviceId }),
    getInputSessionRow: async () => ({ clearedAt: null }),
    stampTrustedDesktopQueuedOrigin, stampTrustedDeviceLinkQueuedOrigin, stampMobileClientOrigin, throwIpcError,
    requireSessionId: same, requireClientId: same, requireQueuedMessage: same, stampTurnUiLanguage: same,
    materializeQueuedOssAttachmentsDeferred: normalizer.materializeQueuedOssAttachmentsDeferred,
    collectQueuedAttachmentRefs: normalizer.collectQueuedAttachmentRefs,
    hydrateQueuedAgentReferences: async (value: AgentInputQueuedMessage) => value,
    getResolvedMainLocale: () => 'en',
    getMainClassicalStyle: () => 'prose',
    ...Object.fromEntries([
      'taskActionInputEditGuard', 'assertTrustedAppRendererEvent', 'readRemoteInputClearBoundaryPrecondition',
      'assertRemoteInputControlBoundary', 'assertRemoteInputClearNotInFlight', 'assertExpectedRemoteInputClearBoundary',
      'readClaimedUiLanguage', 'readClaimedClassicalStyle',
    ].map(name => [name, noop])),
  };
  new Function(...Object.keys(bindings), compiled)(...Object.values(bindings));
  const { enqueue } = createInputEnqueueHarness(queue, { mobile: true });
  const pending = () => queue.getProjection(sid).pendingQueue;
  return {
    relay, sent, pending, message,
    add: (item: AgentInputQueuedMessage) => enqueue({}, sid, item),
    edit: (item: AgentInputQueuedMessage) => handlers.get(MAKER_INVOKE.INPUT_UPDATE_CONTENT)!({}, sid, item.clientId, item),
    merge: (...ids: string[]) => handlers.get(MAKER_INVOKE.INPUT_MERGE)!({}, sid, ids),
    finishTurn: async () => {
      busy = false;
      queue.onTurnEvent(sid, 'done');
      await vi.waitFor(() => expect(sent.length + (queue.getProjection(sid).error ? 1 : 0)).toBe(1));
    },
  };
}

it.each(['image', 'file'] as const)('sends an edited %s after merging it with the next message', async kind => {
  const h = await setup();
  await h.add(h.message('first', 'Look', kind));
  await h.add(h.message('second', 'Then this', kind));
  await h.edit(h.message('first', 'Look closer', kind));
  await vi.waitFor(() => expect([...h.relay.keys()]).toEqual(['relay/second']));
  await h.merge('first', 'second');
  expect(h.pending()).toHaveLength(1);
  await h.finishTurn();
  expect(h.sent).toMatchObject([{ text: 'Look closer\n\nThen this', attachments: ['first', 'second'] }]);
  expect(h.sent[0]!.saved).not.toContain('cindy-oss-attach:');
});

it.each(['image', 'file'] as const)('sends an edited %s merged into an earlier text message', async kind => {
  const h = await setup();
  await h.add(h.message('first', 'Start'));
  await h.add(h.message('second', 'Look', kind));
  await h.edit(h.message('second', 'Look closer', kind));
  await vi.waitFor(() => expect(h.relay.size).toBe(0));
  await h.merge('first', 'second');
  await h.finishTurn();
  expect(h.sent).toMatchObject([{ text: 'Start\n\nLook closer', attachments: ['second'] }]);
  expect(h.sent[0]!.saved).not.toContain('cindy-oss-attach:');
});

it.each(['image', 'file'] as const)('sends an unedited %s after merging', async kind => {
  const h = await setup();
  await h.add(h.message('first', 'Look', kind));
  await h.add(h.message('second', 'Then this'));
  await h.merge('first', 'second');
  expect([...h.relay.keys()]).toEqual(['relay/first']);
  await h.finishTurn();
  expect(h.sent).toMatchObject([{ text: 'Look\n\nThen this', attachments: ['first'] }]);
});

it.each(['image', 'file'] as const)('sends an edited %s that is not merged', async kind => {
  const h = await setup();
  await h.add(h.message('first', 'Look', kind));
  await h.edit(h.message('first', 'Look closer', kind));
  await vi.waitFor(() => expect(h.relay.size).toBe(0));
  await h.finishTurn();
  expect(h.sent).toMatchObject([{ text: 'Look closer', attachments: ['first'] }]);
});

it('sends edited images after merging twice', async () => {
  const h = await setup();
  for (const id of ['first', 'second', 'third']) await h.add(h.message(id, id, 'image'));
  for (const id of ['first', 'third']) await h.edit(h.message(id, `${id} edited`, 'image'));
  await vi.waitFor(() => expect([...h.relay.keys()]).toEqual(['relay/second']));
  await h.merge('first', 'second');
  await h.merge('first', 'third');
  await h.finishTurn();
  expect(h.sent).toMatchObject([{ text: 'first edited\n\nsecond\n\nthird edited', attachments: ['first', 'second', 'third'] }]);
  expect(h.sent[0]!.saved).not.toContain('cindy-oss-attach:');
});

it('keeps the queued preview of inline and annotated images when merging', async () => {
  const h = await setup();
  const images = [
    { base64: 'aW1hZ2U=', mimeType: 'image/png', originalName: 'inline.png' },
    { url: 'cindy-media://blobs/a.png', mimeType: 'image/png', originalName: 'a.png', annotationStrokes: [{ kind: 'rect' }] },
  ];
  const first = h.message('first', 'Look');
  await h.add({ ...first, persistedContent: JSON.stringify({ text: 'Look', images: [], files: [] }),
    chatMessage: { ...first.chatMessage, images } } as unknown as AgentInputQueuedMessage);
  await h.add(h.message('second', 'Then this'));
  await h.merge('first', 'second');
  expect(h.pending()[0]!.chatMessage.images).toEqual(images);
});
