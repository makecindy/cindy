// @vitest-environment jsdom

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { cleanup, render } from '@testing-library/react';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '@/lib/ccAgent.types';
import type { AttachedFile } from '@/lib/fileTypes';
import type { DesktopRemoteOutboxMessageRecord } from '../../main/maker-host/remoteOutboxStoreCore';
import { __testing as dataOwnerTesting, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

vi.mock('../../main/device-link/mediaTransfer.desktop', async () => {
  const { stat } = await import('node:fs/promises');
  return {
    uploadLocalFile: vi.fn(async (file: string) => {
      const { size } = await stat(file);
      return { key: 'uploads/file', contentType: 'text/plain', size, sha256: 'a'.repeat(64) };
    }),
    uploadBuffer: vi.fn(),
    removeRemote: vi.fn(async () => {}),
    mimeOf: () => 'text/plain',
  };
});
vi.mock('../../main/imageCacheStore.desktop', () => ({ resolveSafe: vi.fn() }));
vi.mock('../../main/cindy-media/blobStore.desktop', () => ({ resolveSafe: vi.fn() }));
vi.mock('../../main/maker-ipc/reviewOutboundInput', () => ({ withPreparedOutboundReview: vi.fn() }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useConfirmDialog: () => ({ confirm: vi.fn() }) }));
vi.mock('@/lib/messageService', async (original) => ({
  ...(await original<typeof import('@/lib/messageService')>()),
  list: vi.fn(async () => []), around: vi.fn(async () => []), create: vi.fn(async () => ({})), updateContent: vi.fn(async () => ({})),
}));
vi.mock('@/lib/sessionService', async (original) => ({
  ...(await original<typeof import('@/lib/sessionService')>()),
  get: vi.fn(async () => { throw new Error('[NOT_FOUND] missing'); }),
  update: vi.fn(async () => ({})), touchUserSend: vi.fn(async () => ({})),
}));

import { ErrorBanner } from '@/components/chat/ErrorBanner';
import { RemoteQueueStatus } from '@/components/chat/PendingQueueBubble';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { __resetStickySessionOriginForTest } from '@/features/device-link/stickySessionOrigin';
import { makerChatStore } from '@/lib/makerChatStore';
import { rewriteOutboundMedia } from '../../main/device-link/outboundMedia';
import { createIpcError } from '../../shared/ipc-errors';

const DEVICE = 'computer-x';
const locales = Object.fromEntries(Object.entries(
  import.meta.glob('../i18n/locales/*/common.json', { eager: true, import: 'default' }) as Record<string, Record<string, unknown>>,
).map(([file, resource]) => [file.split('/').at(-2)!, resource]));

describe('sending a message whose attachment is gone from this computer', () => {
  let sequence = 0;
  let root: string;
  let sessionId: string;
  let delivered: string[];
  let beforeUpload: () => void;
  let historyMisses: number;
  let uploadFailures: string[];
  let received: boolean;
  let logged: string[];
  let sentToOtherComputer: string[];
  let saved: Map<string, DesktopRemoteOutboxMessageRecord>;
  const i18n = createInstance();

  const attach = (name: string): AttachedFile => ({
    id: name, name, path: path.join(root, name), ext: path.extname(name), size: 5, category: 'text', mimeType: 'text/plain',
  });
  const put = (...names: string[]) => names.forEach((name) => writeFileSync(path.join(root, name), 'bytes'));
  const pending = () => makerChatStore.getSnapshot(sessionId).pendingQueue;
  const send = (files: AttachedFile[]) =>
    makerChatStore.sendMessage(sessionId, 'look', 'model', 'medium', 'default', '/work', files);
  const settled = () => vi.waitFor(() => {
    expect(pending()[0]?.remoteDelivery).toMatchObject({ state: expect.stringMatching(/failed|unconfirmed/) });
  });
  const shown = () => {
    cleanup();
    return render(
      <I18nextProvider i18n={i18n}><RemoteQueueStatus entry={pending()[0]!} onRetryDelivery={vi.fn()} /></I18nextProvider>,
    ).container.textContent ?? '';
  };

  beforeEach(async () => {
    await i18n.init({ lng: 'zh-CN', resources: { 'zh-CN': { translation: locales['zh-CN']! } }, interpolation: { escapeValue: false } });
    root = mkdtempSync(path.join(tmpdir(), 'missing-attachment-'));
    sessionId = `missing-attachment-${sequence++}`;
    delivered = [];
    beforeUpload = () => {};
    historyMisses = 0;
    uploadFailures = [];
    received = false;
    logged = [];
    sentToOtherComputer = [];
    saved = new Map();
    dataOwnerTesting.reset();
    setDataOwnerGeneration('owner', 0);
    __resetStickySessionOriginForTest();
    const off = () => () => {};
    const projection = {
      sessionId, pendingQueue: [], steeringQueueClientIds: [], queuePaused: false, queueExpanded: false,
      queueInteractionLocks: [], queueEditLocks: [], queueAbortPending: false, error: null, recovery: null, errorRetryText: null,
    };
    window.electronAPI = {
      logToMain: (_level: string, _scope: string, message: string) => { logged.push(message); },
      remoteOutbox: { list: async () => [], upsert: async (record: DesktopRemoteOutboxMessageRecord) => { saved.set(record.clientId, record); }, remove: async () => {}, removeSession: async () => {} },
      maker: {
        onEvent: off, onStatusChanged: off, onInputProjection: off, onInteractionRequest: off, onInteractionDismissed: off,
        input: { getProjection: async () => projection },
      },
      localDb: { messages: { onCreated: off } },
      onUsageMessageTurnCost: off,
      deviceLink: {
        invoke: async (_device: string, channel: string, args: unknown[]) => {
          sentToOtherComputer.push(JSON.stringify(args));
          if (channel === 'maker:input:enqueue' || channel === 'maker:input:steer') {
            beforeUpload();
            const [, item] = await rewriteOutboundMedia(channel, args).catch((error: Error) => {
              uploadFailures.push(error.message);
              throw new Error(`Error invoking remote method 'device-link:invoke': Error: ${
                createIpcError('DEVICE_LINK_MEDIA_TRANSFER_FAILED', error.message).message}`);
            });
            delivered.push((item as { text: string }).text);
            return channel === 'maker:input:steer' ? true : projection;
          }
          if (channel === 'maker:input:get-projection') return projection;
          if (channel === 'local-db:messages:around-client-id' && received) {
            return [{ id: 1, sessionId, role: 'user', clientId: args[1], content: 'look', createdAt: new Date().toISOString() }];
          }
          if (channel === 'local-db:messages:around-client-id' && historyMisses-- > 0) throw new Error('[NOT_FOUND] missing');
          throw new Error('[DEVICE_LINK_TIMEOUT] no answer');
        },
        onRemotePush: off, onStatusChanged: off, onPresenceChanged: off,
      },
    } as unknown as typeof window.electronAPI;
    makerChatStore.initGlobalListeners();
    remoteProjectsStore.setDeviceSessions(DEVICE, DEVICE, [{ id: sessionId } as Session]);
    makerChatStore.enterView(sessionId);
  });

  afterEach(() => {
    cleanup();
    makerChatStore.purgeSession(sessionId);
    makerChatStore.__teardownGlobalListeners();
    remoteProjectsStore.clear();
    dataOwnerTesting.reset();
    rmSync(root, { recursive: true, force: true });
  });

  it('says which file is missing and that the message was not sent', async () => {
    await send([attach('notes.txt')]);
    await settled();
    expect(shown()).toContain('未发送');
    expect(shown()).toContain('找不到附件「notes.txt」的文件');
    expect(shown()).not.toContain(root);
    expect(delivered).toEqual([]);
  });

  it('lists every missing file and leaves out the ones that are here', async () => {
    put('here.txt');
    await send([attach('a.txt'), attach('here.txt'), attach('b.txt')]);
    await settled();
    expect(shown()).toContain('找不到这些附件的文件：a.txt和b.txt');
    expect(shown()).not.toContain('here.txt');
  });

  it.each(Object.entries(locales))('shows complete one-file and several-file sentences in %s', async (locale, resource) => {
    await i18n.init({ lng: locale, resources: { [locale]: { translation: resource } }, interpolation: { escapeValue: false } });
    await send([attach('a.txt')]);
    await settled();
    const single = shown();
    expect(single).toContain('a.txt');
    makerChatStore.purgeSession(sessionId);
    remoteProjectsStore.setDeviceSessions(DEVICE, DEVICE, [{ id: sessionId } as Session]);
    makerChatStore.enterView(sessionId);
    await send([attach('a.txt'), attach('b.txt')]);
    await settled();
    const several = shown();
    expect(several).toContain('b.txt');
    for (const text of [single, several]) expect(text).not.toMatch(/\{\{|remoteOutbox/);
    expect(several.replace(/b\.txt/, '')).not.toContain(single.split('a.txt')[0]);
  });

  it('sends the kept message once the file is back', async () => {
    await send([attach('notes.txt')]);
    await settled();
    put('notes.txt');
    await makerChatStore.retryRemotePendingMessage(sessionId, pending()[0]!.clientId);
    await vi.waitFor(() => expect(delivered).toEqual(['look']));
  });

  it('does not send a different file that took the same name while the app was closed', async () => {
    await send([attach('notes.txt')]);
    await settled();
    const record = saved.get(pending()[0]!.clientId)!;
    makerChatStore.purgeSession(sessionId);
    put('notes.txt');
    remoteProjectsStore.setDeviceSessions(DEVICE, DEVICE, [{ id: sessionId } as Session]);
    makerChatStore.enterView(sessionId);
    makerChatStore.rehydratePersistedRemoteOptimisticSend(record);
    await settled();
    await new Promise((resolve) => setImmediate(resolve));
    expect(delivered).toEqual([]);
    expect(shown()).toContain('发送结果未确认');
  });

  it('counts two missing files that share a name', async () => {
    await send([attach('one/a.txt'), attach('two/a.txt')].map((file) => ({ ...file, name: 'a.txt' })));
    await settled();
    expect(shown()).toContain('找不到这些附件的文件：a.txt和a.txt');
  });

  it('does not single out one file when another name cannot be shown', async () => {
    await send([attach('a.txt'), { ...attach('b.txt'), name: `${'b'.repeat(130)}.txt` }]);
    await settled();
    expect(shown()).toContain('找不到附件的文件');
    expect(shown()).not.toContain('a.txt');
  });

  it('does not claim the message was unsent after an earlier attempt with an unknown result', async () => {
    put('notes.txt');
    beforeUpload = () => { throw new Error('[DEVICE_LINK_TIMEOUT] no answer'); };
    await send([attach('notes.txt')]);
    await settled();
    rmSync(path.join(root, 'notes.txt'));
    beforeUpload = () => {};
    historyMisses = 1;
    await makerChatStore.retryRemotePendingMessage(sessionId, pending()[0]!.clientId);
    await vi.waitFor(() => expect(uploadFailures).toEqual(['Attachment transfer failed (source_missing:0)']));
    await vi.waitFor(() => expect(pending()[0]?.remoteDelivery).toMatchObject({ state: 'unconfirmed' }));
    expect(shown()).toContain('发送结果未确认');
    expect(shown()).not.toContain('未发送');
  });

  describe('after an attempt whose result is unknown', () => {
    const retry = async (misses: number) => {
      historyMisses = misses;
      await makerChatStore.retryRemotePendingMessage(sessionId, pending()[0]!.clientId);
    };

    beforeEach(async () => {
      put('notes.txt');
      beforeUpload = () => { throw new Error('[DEVICE_LINK_TIMEOUT] no answer'); };
      await send([attach('notes.txt')]);
      await settled();
      rmSync(path.join(root, 'notes.txt'));
      beforeUpload = () => {};
    });

    it('says on every retry that the message may have arrived and which file is missing', async () => {
      for (const attempt of [1, 2]) {
        await retry(1);
        await vi.waitFor(() => expect(uploadFailures).toHaveLength(attempt));
        await settled();
        expect(shown()).toContain('发送结果未确认');
        expect(shown()).toContain('电脑可能已经收到这条消息，重试时会先核对。');
        expect(shown()).toContain('找不到附件「notes.txt」的文件');
        expect(shown()).not.toContain('未发送');
        expect(pending()).toHaveLength(1);
        expect(delivered).toEqual([]);
      }
    });

    it('names the file without suggesting it may have arrived once the other computer says it did not', async () => {
      await retry(2);
      await vi.waitFor(() => expect(uploadFailures).toHaveLength(1));
      await settled();
      expect(shown()).toContain('未发送');
      expect(shown()).toContain('找不到附件「notes.txt」的文件');
      expect(shown()).not.toContain('可能已经收到');
      expect(delivered).toEqual([]);
    });

    it('drops the notice once the message turns out to have arrived', async () => {
      await retry(1);
      await settled();
      expect(shown()).toContain('找不到附件「notes.txt」的文件');
      received = true;
      await retry(0);
      await vi.waitFor(() => expect(pending()).toEqual([]));
      expect(uploadFailures).toHaveLength(1);
      expect(delivered).toEqual([]);
    });

    it('sends the message once after the file is back', async () => {
      await retry(1);
      await settled();
      expect(shown()).toContain('找不到附件「notes.txt」的文件');
      put('notes.txt');
      await retry(1);
      await vi.waitFor(() => expect(delivered).toEqual(['look']));
      expect(pending().filter((item) => item.remoteDelivery)).toEqual([]);
    });

    it('does not repeat that the file is missing when a retry ends before looking for it', async () => {
      await retry(1);
      await settled();
      expect(shown()).toContain('找不到附件「notes.txt」的文件');
      put('notes.txt');
      await retry(0);
      await settled();
      expect(uploadFailures).toHaveLength(1);
      expect(shown()).toContain('发送结果未确认');
      expect(shown()).not.toContain('找不到');
      expect(pending()).toHaveLength(1);
    });

    it('keeps the notice out of logs, saved messages and the other computer', async () => {
      await retry(1);
      await settled();
      expect(shown()).toContain('找不到附件「notes.txt」的文件');
      put('notes.txt');
      await retry(1);
      await vi.waitFor(() => expect(delivered).toEqual(['look']));
      expect(logged.join('\n')).not.toContain('notes.txt');
      expect(logged.join('\n')).not.toContain(root);
      expect(sentToOtherComputer.join('\n')).not.toMatch(/missingAttachments|remoteDelivery/);
      expect(JSON.stringify([...saved.values()])).not.toMatch(/missingAttachments|remoteDelivery/);
    });
  });

  it('names the missing file when adding to the current turn', async () => {
    await makerChatStore.steerMessage(sessionId, 'look', 'model', 'medium', 'default', '/work', [attach('notes.txt')]);
    await vi.waitFor(() => expect(makerChatStore.getSnapshot(sessionId).error).toBeTruthy());
    const { container } = render(
      <I18nextProvider i18n={i18n}><ErrorBanner error={makerChatStore.getSnapshot(sessionId).error!} onRetry={vi.fn()} /></I18nextProvider>,
    );
    expect(container.textContent).toContain('找不到附件「notes.txt」的文件');
    expect(container.textContent).not.toContain(root);
  });

  it('keeps the old wording when the result is unknown', async () => {
    put('notes.txt');
    beforeUpload = () => { throw new Error('[DEVICE_LINK_TIMEOUT] no answer'); };
    await send([attach('notes.txt')]);
    await settled();
    expect(shown()).toContain('发送结果未确认');
    expect(shown()).not.toContain('找不到');
  });
});
