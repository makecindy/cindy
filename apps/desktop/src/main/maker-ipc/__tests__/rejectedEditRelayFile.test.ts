import { readFileSync, promises as fs } from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { ScriptTarget, transpileModule } from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { AgentInputCoordinator } from '../agent-input-coordinator.desktop.js';
import { MAKER_INVOKE } from '../channels.js';
import { createInputEnqueueHarness, createInputSteerHarness } from './inputEnqueueHarness.js';
import { createAttachmentNormalizer } from '../normalizeAttachments.js';
import { QueuedAttachmentOwnershipRegistry } from '../queuedAttachmentOwnership.js';
import { applyPersistedAttachments, resolveRestoredAttachmentRefs } from '../attachmentReplay.js';
import { redactInputProjectionForSharedGuest } from '../../device-link/sharedTaskMessageOrigin.js';
import { stampTrustedDesktopQueuedOrigin, stampTrustedDeviceLinkQueuedOrigin } from '../makerSendTransaction.js';
import { stampMobileClientOrigin } from '../mobileClientPromptNote.js';
import { createImageCacheStore } from '../../imageCacheStore.js';
import { createBlobStore } from '../../cindy-media/blobStore.js';
import { isRemoteAttachmentRef, parseRemoteAttachmentRef } from '../../device-link/remoteAttachment.js';
import { AttachmentIntegrityError } from '../../device-link/mediaTransfer.js';
import { createRemoteAttachmentCore } from '../../device-link/remoteAttachmentCore.js';
import { buildAttachmentOssRef } from '../../../shared/attachmentOssRef.js';
import { throwIpcError } from '../../utils/ipcValidate.js';
import type { AgentInputProjection, AgentInputQueuedMessage } from '../../../shared/agentInputQueue.js';

const source = readFileSync(new URL('../register.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const segment = (start: string, end: string, after = start) => {
  const from = source.indexOf(start);
  const to = source.indexOf(end, source.indexOf(after, from));
  if (from < 0 || to < from) throw new Error('Missing queue edit wiring: ' + start);
  return source.slice(from, to);
};
const compiledEdit = transpileModule([
  segment('  const queuedAttachmentOwnership = new QueuedAttachmentOwnershipRegistry(', '  const abortInputSession = '),
  segment('  function readQueuedEditorProvenance(', '\n  );', '    MAKER_INVOKE.INPUT_UPDATE_CONTENT,'),
  '\n  );',
].join('\n'), { compilerOptions: { target: ScriptTarget.ES2022 } }).outputText;

const sid = 'session';
const clientId = 'phone-image';
const bytes = Buffer.from('image');

function gate() {
  let open!: () => void;
  const opened = new Promise<void>(resolve => { open = resolve; });
  return { opened, open };
}

async function queuedRelayImage(onTestFinished: (cleanup: () => Promise<void>) => void) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-rejected-edit-')));
  onTestFinished(() => fs.rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const relay = new Map<string, Buffer>();
  const beforeDownload = vi.fn(async () => {});
  const upload = (key: string, data = bytes) => {
    relay.set(key, data);
    return buildAttachmentOssRef({
      ossKey: key, originalName: 'a.png', mimeType: 'image/png',
      size: data.length, sha256: createHash('sha256').update(data).digest('hex'),
    });
  };
  const blobs = createBlobStore({ getUserDataDir: () => root });
  const staged = new Set<string>();
  let stored = 0;
  const normalizer = createAttachmentNormalizer({
    getTempDir: () => root,
    getTaskLocation: async () => 'local',
    imageCacheStore: createImageCacheStore(() => root),
    cindyMediaBlobStore: blobs,
    cindyMediaLedger: { removeRefById: async (id: string) => { staged.delete(id); } } as never,
    ingestMedia: (async ({ filePath }: { filePath: string }) => {
      stored += 1;
      const url = `cindy-media://blobs/${String(stored).padStart(64, '0')}.png`;
      const target = blobs.resolveSafe(url).absPath;
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.copyFile(filePath, target);
      staged.add(`copy-${stored}`);
      return { url, refIds: [`copy-${stored}`] };
    }) as never,
    isRemoteAttachmentRef,
    parseRemoteAttachmentRef,
    materializeRemoteAttachment: (parsed, destination, integrity, peer) => createRemoteAttachmentCore({
      copyPeerAttachment: async () => { throw new Error('unexpected direct download'); },
      downloadToFile: async (key, destination) => {
        await beforeDownload();
        const data = relay.get(key);
        if (!data) throw new Error('relay file is gone');
        await fs.writeFile(destination, data);
      },
    })(parsed, destination, integrity, undefined, peer),
    removeRemote: async (key: string) => { relay.delete(key); },
  });
  const delivered: Buffer[][] = [];
  const beforeSend = vi.fn(async () => {});
  let busy = true;
  const steerToAgent = vi.fn(async () => {});
  const queue = new AgentInputCoordinator({
    sendToAgent: async (id, message, _createOpts, sendOpts) => {
      await beforeSend();
      const ready = await normalizer.materializeDirectSendOssAttachments(id, message, sendOpts);
      const { content } = ready.message as { content: Array<{ type: string; path?: string }> };
      delivered.push(await Promise.all(content.flatMap(block => block.type === 'image'
        ? [fs.readFile(blobs.resolveSafe(String(block.path)).absPath)] : [])));
      busy = true;
      return { kind: 'session-dispatch', source: 'test', dispatched: true };
    },
    steerToAgent, abortSession: async () => {}, isTurnRunning: () => busy, closeSessionForRebuild: async () => {},
    hasPendingInteraction: () => false, getAgentKind: () => 'codex', getSdkSessionId: async () => undefined,
    createUserMessage: (async () => ({ id: 'row' })) as never, touchUserSend: async () => {}, emitProjection: () => {},
    persistQueueSnapshot: async () => {}, awaitQueuePersistence: async () => {},
  });
  const message = (ref: string, text = 'Look'): AgentInputQueuedMessage => {
    const images = [{ url: ref, mimeType: 'image/png', originalName: 'a.png' }];
    return {
      clientId, text, persistedContent: JSON.stringify({ text, images }),
      workingDir: '/repo', model: 'model', effort: 'medium', permissionMode: 'default', durableDelivery: true,
      files: [{ id: 'image', name: 'a.png', path: ref, url: ref, ext: '.png', size: bytes.length, category: 'image', mimeType: 'image/png' }],
      chatMessage: { clientId, content: text, role: 'user', images, createdAt: new Date(0).toISOString() },
      createOpts: { agentKind: 'codex', model: 'model', workingDir: '/repo' },
    } as AgentInputQueuedMessage;
  };
  const edit = (item: AgentInputQueuedMessage, hydrate = async (value: AgentInputQueuedMessage) => value) => {
    type Edit = (event: object, id: string, cid: string, next: unknown) => Promise<AgentInputProjection>;
    const handlers = new Map<string, Edit>();
    const noop = () => undefined;
    const bindings = {
      MAKER_INVOKE, QueuedAttachmentOwnershipRegistry,
      ipcMain: { handle: (channel: string, fn: Edit) => handlers.set(channel, fn) },
      log: { warn: noop },
      inputCoordinator: queue,
      awaitQueuedSnapshotWrite: async () => {},
      isDeviceLinkInvoke: () => false,
      isMobileControllerInvoke: () => false,
      stampTrustedDesktopQueuedOrigin, stampTrustedDeviceLinkQueuedOrigin, stampMobileClientOrigin, throwIpcError,
      requireSessionId: (id: string) => id,
      requireClientId: (id: string) => id,
      requireQueuedMessage: (value: AgentInputQueuedMessage) => value,
      materializeQueuedOssAttachmentsDeferred: normalizer.materializeQueuedOssAttachmentsDeferred,
      collectQueuedAttachmentRefs: normalizer.collectQueuedAttachmentRefs,
      resolveRestoredAttachmentRefs,
      hydrateQueuedAgentReferences: hydrate,
      stampTurnUiLanguage: (value: AgentInputQueuedMessage) => value,
      getResolvedMainLocale: () => 'en',
      getMainClassicalStyle: () => 'prose',
      ...Object.fromEntries([
        'getDeviceLinkInvokeContext', 'readDeviceLinkInvokeSourceDevice', 'taskActionInputEditGuard',
        'assertTrustedAppRendererEvent', 'readRemoteInputClearBoundaryPrecondition', 'assertRemoteInputControlBoundary',
        'readClaimedUiLanguage', 'readClaimedClassicalStyle',
      ].map(name => [name, noop])),
    };
    new Function(...Object.keys(bindings), compiledEdit)(...Object.values(bindings));
    return handlers.get(MAKER_INVOKE.INPUT_UPDATE_CONTENT)!({}, sid, item.clientId, item);
  };
  const ref = upload('relay/original.png');
  await createInputEnqueueHarness(queue, { mobile: true }).enqueue({}, sid, message(ref));
  const pending = () => queue.getProjection(sid).pendingQueue;
  expect(pending()[0]?.files?.[0]?.url).toBe(ref);
  return {
    queue, relay, upload, staged, message, edit, pending, delivered, beforeDownload, beforeSend, steerToAgent, ref,
    steer: () => createInputSteerHarness(queue, { remote: false }).steer({}, sid, pending()[0]!, { removeFromQueue: true }),
    finishTurn: async () => {
      busy = false;
      queue.onTurnEvent(sid, 'done');
      await vi.waitFor(() => expect(delivered.length + (queue.getProjection(sid).error ? 1 : 0)).toBe(1));
    },
  };
}

describe('a queued edit that is not applied', () => {
  it('delivers the original image when nothing edits the row', async ({ onTestFinished }) => {
    const h = await queuedRelayImage(onTestFinished);
    await h.finishTurn();
    expect(h.delivered).toEqual([[bytes]]);
  });

  it('keeps the original image when steering takes the row first and is then stopped', async ({ onTestFinished }) => {
    const h = await queuedRelayImage(onTestFinished);
    const downloaded = gate();
    const resume = gate();
    const editing = h.edit(h.message(h.ref, 'Look closer'), async item => {
      downloaded.open();
      await resume.opened;
      return item;
    });
    await downloaded.opened;
    const stop = gate();
    h.steerToAgent.mockImplementationOnce(async () => {
      await stop.opened;
      throw new Error('stopped');
    });
    const steering = h.steer();
    await vi.waitFor(() => expect(h.queue.getProjection(sid).steeringQueueClientIds).toEqual([clientId]));
    resume.open();
    await editing;
    expect(h.pending()[0]?.text).toBe('Look');
    stop.open();
    expect(await steering).toBe(false);
    expect(h.pending()[0]?.files?.[0]?.url).toBe(h.ref);
    expect(h.staged.size).toBe(0);
    expect([...h.relay.keys()]).toEqual(['relay/original.png']);
    await h.finishTurn();
    expect(h.delivered).toEqual([[bytes]]);
  });

  it('keeps the original image when the edit fails after downloading it', async ({ onTestFinished }) => {
    const h = await queuedRelayImage(onTestFinished);
    await expect(h.edit(h.message(h.ref, 'Look closer'), async () => { throw new Error('reference lookup failed'); }))
      .rejects.toThrow('reference lookup failed');
    expect(h.pending()[0]?.files?.[0]?.url).toBe(h.ref);
    expect(h.staged.size).toBe(0);
    await h.finishTurn();
    expect(h.delivered).toEqual([[bytes]]);
  });

  it('keeps the original image when the download for the edit arrives incomplete', async ({ onTestFinished }) => {
    const h = await queuedRelayImage(onTestFinished);
    h.beforeDownload.mockRejectedValueOnce(new AttachmentIntegrityError('size', 'incomplete download'));
    await expect(h.edit(h.message(h.ref, 'Look closer'))).rejects.toThrow('Attachment transfer failed');
    expect(h.pending()[0]?.files?.[0]?.url).toBe(h.ref);
    await h.finishTurn();
    expect(h.delivered).toEqual([[bytes]]);
  });

  it('keeps the original image for a row that starts sending while it is being edited', async ({ onTestFinished }) => {
    const h = await queuedRelayImage(onTestFinished);
    const downloaded = gate();
    const resume = gate();
    const editing = h.edit(h.message(h.ref, 'Look closer'), async item => {
      downloaded.open();
      await resume.opened;
      return item;
    });
    await downloaded.opened;
    const sending = gate();
    h.beforeSend.mockImplementationOnce(() => sending.opened);
    const finished = h.finishTurn();
    await vi.waitFor(() => expect(h.beforeSend).toHaveBeenCalledOnce());
    expect(h.pending()).toEqual([]);
    resume.open();
    await editing;
    sending.open();
    await finished;
    expect(h.delivered).toEqual([[bytes]]);
  });

  it('removes a relay image uploaded only for the edit that failed', async ({ onTestFinished }) => {
    const h = await queuedRelayImage(onTestFinished);
    const added = h.message(h.upload('relay/added.png'));
    const next = h.message(h.ref);
    next.files = [...next.files!, { ...added.files![0]!, id: 'added' }];
    await expect(h.edit(next, async () => { throw new Error('reference lookup failed'); })).rejects.toThrow('reference lookup failed');
    expect([...h.relay.keys()]).toEqual(['relay/original.png']);
    expect(h.staged.size).toBe(0);
  });

  it('removes the original once an applied edit has its own copy', async ({ onTestFinished }) => {
    const h = await queuedRelayImage(onTestFinished);
    await h.edit(h.message(h.ref, 'Look closer'));
    expect(h.pending()[0]?.text).toBe('Look closer');
    await vi.waitFor(() => expect(h.relay.size).toBe(0));
    await h.finishTurn();
    expect(h.delivered).toEqual([[bytes]]);
  });

  it('reuses committed host files when a guest edits a requeued persisted row after OSS cleanup', async ({ onTestFinished }) => {
    const h = await queuedRelayImage(onTestFinished);
    const persisted = await h.edit(h.message(h.ref, 'Look'));
    const storedRow = (h.queue as unknown as {
      states: Map<string, { pendingQueue: AgentInputQueuedMessage[] }>;
    }).states.get(sid)!.pendingQueue[0]!;
    expect(persisted.pendingQueue[0]?.files?.[0]?.url).toMatch(/^cindy-media:\/\/blobs\//);
    const localUrl = storedRow.files![0]!.url!;
    const localAbsPath = storedRow.files![0]!.path!;
    const originalMessage = h.message(h.ref, 'Look');
    storedRow.files = originalMessage.files;
    storedRow.chatMessage = originalMessage.chatMessage;
    storedRow.persistedContent = originalMessage.persistedContent;
    applyPersistedAttachments(
      storedRow,
      JSON.stringify({ text: 'Look', images: [{ url: localUrl, mimeType: 'image/png', originalName: 'a.png' }] }),
      new Map([[h.ref, { url: localUrl, absPath: localAbsPath }]]),
    );
    await vi.waitFor(() => expect(h.relay.size).toBe(0));
    h.beforeDownload.mockClear();

    const guestProjection = redactInputProjectionForSharedGuest(h.queue.getProjection(sid));
    const guestRow = guestProjection.pendingQueue[0]!;
    expect(guestRow.files?.[0]?.url).toBe(localUrl);
    expect(guestRow.files?.[0]?.path).toBe(localUrl);
    expect(guestRow.files?.[0]?.pathOrigin).toBeUndefined();

    expect(guestRow.chatMessage.images).toMatchObject([{ url: localUrl }]);
    expect(JSON.parse(guestRow.persistedContent).images).toMatchObject([{ url: localUrl }]);
    expect(JSON.stringify(guestRow)).not.toContain(JSON.stringify(localAbsPath).slice(1, -1));
    expect(await fs.readFile(localAbsPath)).toEqual(bytes);

    const editedFromGuest: AgentInputQueuedMessage = {
      ...guestRow,
      text: 'Look closer guest edit',
      persistedContent: JSON.stringify({
        text: 'Look closer guest edit',
        images: [{ url: localUrl, mimeType: 'image/png', originalName: 'a.png' }],
      }),
      chatMessage: {
        ...guestRow.chatMessage,
        content: 'Look closer guest edit',
      },
    };
    const afterEdit = await h.edit(editedFromGuest);
    expect(h.beforeDownload).not.toHaveBeenCalled();
    expect(afterEdit.pendingQueue[0]?.text).toBe('Look closer guest edit');
    expect(afterEdit.pendingQueue[0]?.files?.[0]?.url).toBe(localUrl);
    expect(afterEdit.pendingQueue[0]?.files?.[0]?.path).toBe(localAbsPath);
    expect(afterEdit.pendingQueue[0]?.files?.[0]?.pathOrigin).toBe('desktop-host');

    const nextGuestProjection = redactInputProjectionForSharedGuest(afterEdit);
    expect(nextGuestProjection.pendingQueue[0]?.files?.[0]?.url).toBe(localUrl);
    expect(nextGuestProjection.pendingQueue[0]?.files?.[0]?.path).toBe(localUrl);
    expect(nextGuestProjection.pendingQueue[0]?.files?.[0]?.pathOrigin).toBeUndefined();
    expect(nextGuestProjection.pendingQueue[0]?.persistedContent).toContain(localUrl);
    expect(nextGuestProjection.pendingQueue[0]?.persistedContent).not.toContain(localAbsPath);

    await h.finishTurn();
    expect(h.delivered).toEqual([[bytes]]);
  });
});
