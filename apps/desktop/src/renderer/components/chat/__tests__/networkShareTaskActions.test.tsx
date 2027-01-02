// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { Tooltip } from '@/components/ui/tooltip';
import { _resetStore, getBucket } from '@/features/right-sidebar/store';
import { i18n } from '@/i18n';
import { clearDraft, getDraft } from '@/lib/composerDraftStore';
import type { SessionFileOrigin } from '@/lib/sessionFileOrigin';
import { ChatSessionFileProvider, type ChatSessionFileContextValue } from '../ChatSessionFileContext';
import { MarkdownRenderer } from '../MarkdownRenderer';

vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 'test-owner' } }) }));
vi.mock('@/features/right-sidebar/lib/detachedSidebarRouting', () => ({
  routeSidebarCommand: vi.fn(async () => 'attached'),
}));

const PLAIN = `xdt-file://local/?path=${encodeURIComponent('//nas/share/a.png')}`;
const KEYED = `${PLAIN}&network-key=issued-key`;
const SHARE_LINK = '\\\\nas\\share\\a.png';
const label = (key: string) => i18n.t(key);
const cacheMediaForSession = vi.fn(async () => ({
  url: 'cindy-media://blobs/sent.png', name: 'a.png', ext: '.png', size: 3, mimeType: 'image/png',
}));

function openShareImage(ctx: ChatSessionFileContextValue) {
  vi.stubGlobal('electronAPI', { platform: 'win32', networkFileKey: 'issued-key', cacheMediaForSession });
  render(
    <ChatSessionFileProvider value={ctx}>
      <MarkdownRenderer workingDir={ctx.workingDir} currentSessionId="s1" content="![a](file://nas/share/a.png)" />
    </ChatSessionFileProvider>,
    { wrapper: Tooltip.Provider },
  );
  expect(document.querySelector('img')).toBeNull();
  fireEvent.click(screen.getByRole('link', { name: SHARE_LINK }));
  const image = document.querySelector('img')!;
  expect(image.getAttribute('src')).toBe(KEYED);
  Object.defineProperty(image, 'naturalWidth', { configurable: true, value: 200 });
  Object.defineProperty(image, 'naturalHeight', { configurable: true, value: 100 });
  fireEvent.load(image);
}

const closed = () => waitFor(() => expect(document.querySelector('img')).toBeNull());

async function sendToChat() {
  fireEvent.click(screen.getByRole('button', { name: label('chat.media.sendToChat') }));
  await waitFor(() => expect(getDraft('s1')?.attachments).toMatchObject([{ url: 'cindy-media://blobs/sent.png' }]));
  expect(cacheMediaForSession).toHaveBeenCalledExactlyOnceWith({ url: KEYED, sessionId: 's1' });
  await closed();
}

afterEach(() => {
  cleanup();
  clearDraft('s1');
  clearDraft('sender');
  _resetStore();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe('a share image opened from a message', () => {
  it.each<[string, SessionFileOrigin, string]>([
    ['another device', { kind: 'device', deviceId: 'dev-1' }, 'C:\\proj'],
    ['an SSH host', { kind: 'ssh', remoteHostId: 'host-1' }, '/srv/proj'],
  ])('keeps the actions of a task on %s while reading the file here', async (_label, origin, workingDir) => {
    openShareImage({ sessionId: 's1', workingDir, origin, localConfirmed: false });
    fireEvent.click(screen.getByRole('button', { name: label('chat.markdownRenderer.openInSidebarBrowser') }));
    await waitFor(() => expect(getBucket('s1').tabs).toMatchObject([
      { kind: 'media-preview', state: { kind: 'image', src: PLAIN } },
    ]));
    await closed();
    cleanup();
    openShareImage({ sessionId: 's1', workingDir, origin, localConfirmed: false });
    await sendToChat();
  });

  it.each<[string, SessionFileOrigin]>([
    ['this computer', { kind: 'local' }],
    ['another device', { kind: 'device', deviceId: 'dev-1' }],
  ])('goes to the open task when a teammate on %s sent the message', async (_label, origin) => {
    openShareImage({
      sessionId: 'sender', workingDir: 'C:\\proj', origin, localConfirmed: origin.kind === 'local', disableFileSidebar: true,
    });
    expect(screen.queryByRole('button', { name: label('chat.markdownRenderer.openInSidebarBrowser') })).toBeNull();
    await sendToChat();
    expect(getDraft('sender')).toBeUndefined();
  });
});
