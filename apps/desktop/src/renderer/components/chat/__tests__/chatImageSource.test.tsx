// @vitest-environment jsdom

import { buildPeerAttachmentRef } from '@cindy/device-link';
import { cleanup, fireEvent, render } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES } from '@/cindy-brain/PluginUiContributions';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { Tooltip } from '@/components/ui/tooltip';
import i18n from '@/i18n';
import type { QueuedMessage } from '@/lib/makerChatStore';
import { LOCAL_FILE_ORIGIN, resolveSessionFileOrigin } from '@/lib/sessionFileOrigin';
import { buildAttachmentOssRef, buildLegacyAttachmentOssRef } from '../../../../shared/attachmentOssRef';
import { ChatImageView } from '../ChatImageView';
import { ChatSessionFileProvider } from '../ChatSessionFileContext';
import { PendingQueueBubble } from '../PendingQueueBubble';

vi.mock('@/hooks/useReducedMotion', () => ({ useReducedMotion: () => true }));
vi.mock('@/components/chat/ImageLightbox', () => ({ ImageLightbox: () => null }));

const BLOB_URL = `cindy-media://blobs/${'a'.repeat(64)}.png`;
const OSS_REF = buildAttachmentOssRef({ ossKey: 'oss/a.png', mimeType: 'image/png', originalName: 'a.png' });
const LEGACY_REF = buildLegacyAttachmentOssRef({ ossKey: 'oss/a.png', mimeType: 'image/png', originalName: 'a.png' });
const PEER_REF = buildPeerAttachmentRef({
  ticket: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', size: 11, sha256: 'a'.repeat(64), mimeType: 'image/png',
});

function wrap(children: React.ReactNode, deviceId?: string) {
  const origin = deviceId ? resolveSessionFileOrigin(deviceId, null, 'session-1') : LOCAL_FILE_ORIGIN;
  return (
    <MemoryRouter>
      <ConfirmDialogProvider>
        <Tooltip.Provider>
          <ChatSessionFileProvider value={{ sessionId: 'session-1', workingDir: '', origin }}>
            {children}
          </ChatSessionFileProvider>
        </Tooltip.Provider>
      </ConfirmDialogProvider>
    </MemoryRouter>
  );
}

type BubbleState = Partial<Pick<ComponentProps<typeof PendingQueueBubble>, 'retainedUnsent' | 'steeringClientIds' | 'holdPerMessage'>>
  & { entry?: Partial<QueuedMessage> };

function queueBubble(url: string, deviceId?: string, { entry: entryState, ...props }: BubbleState = {}) {
  const entry = {
    ...entryState,
    clientId: 'q-image',
    text: 'Look',
    createOpts: { workingDir: '' },
    chatMessage: {
      clientId: 'q-image',
      role: 'user' as const,
      content: 'Look',
      createdAt: '2026-12-15T00:00:00Z',
      images: [{ url, mimeType: 'image/png', originalName: 'a.png' }],
    },
  } as QueuedMessage;
  return wrap(
    <PendingQueueBubble
      pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
      entry={entry}
      sessionId="session-1"
      viewerAccountId="acct-self"
      index={0}
      count={1}
      editingClientId={null}
      steeringClientIds={[]}
      editLocks={[]}
      interactionLocks={[]}
      onEdit={vi.fn()}
      onRemove={vi.fn()}
      onMove={vi.fn()}
      {...props}
    />,
    deviceId,
  );
}

afterEach(cleanup);

describe('chat images whose address the page cannot load', () => {
  it.each([
    ['current OSS', OSS_REF, undefined],
    ['legacy OSS', LEGACY_REF, undefined],
    ['peer', PEER_REF, undefined],
    ['current OSS on another computer', OSS_REF, 'device-1'],
  ])('never requests a queued %s transfer and shows the image once its address is loadable', (_label, ref, deviceId) => {
    const view = render(queueBubble(ref, deviceId));
    const expectPlaceholder = () => {
      expect(view.container.querySelector('img')).toBeNull();
      expect(view.container.innerHTML).not.toContain(ref);
      expect(view.container.querySelector('[data-user-image-tile]')?.getAttribute('data-tile-state')).toBe('failed');
      expect(view.getByText(i18n.t('chat.imageMissing.unavailable'))).toBeTruthy();
      expect(view.queryByRole('button', { name: new RegExp(i18n.t('commonUi.retry')) })).toBeNull();
    };
    expectPlaceholder();
    fireEvent.focus(window);
    fireEvent(window, new Event('online'));
    expectPlaceholder();

    view.rerender(queueBubble(BLOB_URL, deviceId));
    expect(view.container.querySelector('img')?.getAttribute('src'))
      .toMatch(deviceId ? /^cindy-remote-media:\/\// : /^cindy-media:\/\//);
    expect(view.container.querySelector('[data-tile-state]')).toBeNull();
  });

  it.each<[string, BubbleState]>([
    ['waiting its turn', {}],
    ['waiting for the other computer', { entry: { waitingForRemoteAccount: true } }],
    ['held', { holdPerMessage: true, entry: { held: true } }],
    ['being steered into the running turn', { steeringClientIds: ['q-image'] }],
    ['refused by the other computer', { entry: { remoteDelivery: { state: 'failed' } } }],
    ['kept after a failed send', { retainedUnsent: true, entry: { remoteDelivery: { state: 'failed' } } }],
  ])('describes the image the same way for a message %s', (_label, state) => {
    const view = render(queueBubble(OSS_REF, undefined, state));
    expect(view.container.querySelector('img')).toBeNull();
    expect(view.container.querySelector('[data-user-image-tile]')?.textContent)
      .toBe(`${i18n.t('chat.imageMissing.unavailable')}a.png`);
  });

  it.each([OSS_REF, 'sandbox:/mnt/data/a.png', 'attachment:a.png', 'cid:part-1', 'clipboard://a.png', 'C:\\pictures\\a.png'])(
    'shows an unavailable placeholder without requesting %s',
    (src) => {
      const view = render(wrap(<ChatImageView src={src} filename="a.png" variant="tool-output" sessionId="session-1" />));
      expect(view.container.querySelector('img')).toBeNull();
      expect(view.getByText(i18n.t('chat.imageMissing.unavailable'))).toBeTruthy();
      expect(view.getByText('a.png')).toBeTruthy();
      expect(view.queryByRole('button')).toBeNull();
    },
  );

  it.each([BLOB_URL, 'xdt-image://session-1/a.png', 'https://example.com/a.png', 'data:image/png;base64,AAAA'])(
    'keeps rendering %s',
    (src) => {
      const view = render(wrap(<ChatImageView src={src} filename="a.png" variant="user-attached" sessionId="session-1" />));
      const image = view.container.querySelector('img');
      expect(image?.getAttribute('src')).toBe(src === BLOB_URL ? `${src}?composer-preview=1` : src);
      expect(image?.getAttribute('data-gallery-src')).toBe(src);
    },
  );
});
