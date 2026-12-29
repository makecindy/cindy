import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { setMainLocale } from '../../../i18n.desktop';
import type { DbClient } from '../../../localDb/client/DbClient';
import { encryptWechatContextToken } from '../contextCrypto';
import { buildWechatAdapter } from '../adapter';
import { restoredConnection } from './wechatFixtures';

vi.mock('../mediaStaging', async (importOriginal) => ({
  ...await importOriginal<typeof import('../mediaStaging')>(),
  removeReleasedWechatFiles: vi.fn(async () => undefined),
}));

beforeEach(() => setMainLocale('zh-CN'));
afterEach(() => setMainLocale('en'));

const images = (count: number) => Array.from({ length: count }, (_, index) => `/synthetic/image-${index}.png`);

it.each([
  { name: 'keeps a reply within the limit unchanged', text: '完成', count: 4, expected: '完成' },
  { name: 'reports the images left out of a reply', text: '完成', count: 6, expected: '完成\n\n有 2 张图片未能作为附件发送。' },
  { name: 'reports them when the reply has images only', text: '', count: 5, expected: '有 1 张图片未能作为附件发送。' },
  { name: 'does not repeat a notice the reply already carries', text: '完成\n\n有 2 张图片未能作为附件发送。', count: 5, reported: true,
    expected: '完成\n\n有 2 张图片未能作为附件发送。' },
])('$name', async ({ text, count, expected, reported }) => {
  const { im, db } = restoredConnection(() => 0);
  let leased = false;
  vi.mocked(db.tx).mockImplementation((async (name: string) => {
    if (name === 'wechatCommitTerminal') return { committed: true };
    if (name !== 'wechatLeaseNextTask' || leased) return null;
    leased = true;
    return {
      id: 'image-task', bindingEpoch: 'epoch', peerId: 'owner', sessionId: 'image-session', conversationEpoch: 1,
      payloadJson: JSON.stringify({ text: 'draw', attachments: [], unsupportedMedia: [] }),
      context: encryptWechatContextToken('context', Buffer.alloc(32, 3), 'epoch', 'image-task'),
      attempts: 0, receivedAt: 1, expiresAt: Date.now() + 60_000,
    };
  }) as DbClient['tx']);
  im.attachTurnRuntime({ runner: {
    stopActiveTurn: vi.fn(async () => undefined),
    dispatchAgentTurn: async () => {
      await im.commitFinal({ userId: 'owner', text, terminal: 'done', mediaAbsPaths: images(count),
        ...(reported ? { unsentImagesReported: true } : {}) });
      return { kind: 'accepted', terminal: Promise.resolve({ kind: 'done' }) };
    },
  } } as never);
  await im.init();
  try {
    const committed = () => vi.mocked(db.tx).mock.calls.find(([name]) => name === 'wechatCommitTerminal');
    await vi.waitFor(() => expect(committed()).toBeDefined());
    const { outbox } = committed()![1] as {
      outbox: Array<{ text: string; chunkIndex: number; mediaJson?: string }>;
    };
    const limit = Math.min(count, 4);
    expect(outbox.map((item) => item.chunkIndex)).toEqual(Array.from({ length: limit + 1 }, (_, index) => index));
    expect(outbox.map((item) => item.text)).toEqual([expected, ...Array<string>(limit).fill('')]);
    const media = outbox.slice(1).flatMap((item) => JSON.parse(item.mediaJson!) as Array<{ absPath: string }>);
    expect(media.map((item) => item.absPath)).toEqual(images(limit));
  } finally {
    await im.dispose();
  }
});

it('declares the reply image limit that commitFinal applies', () => {
  const { im } = restoredConnection(() => 0);
  const adapter = buildWechatAdapter(im, {
    agentKind: 'claude-code', defaultModel: 'claude-opus-4-7', defaultPermissionMode: 'auto',
  });
  expect(adapter.output).toMatchObject({ kind: 'chunked-text', maxReplyImages: 4 });
});
