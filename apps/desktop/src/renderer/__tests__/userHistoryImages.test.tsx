// @vitest-environment jsdom

import { act, cleanup, render } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it } from 'vitest';
import { EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES } from '@/cindy-brain/PluginUiContributions';
import { UserMessage } from '@/components/chat/UserMessage';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { Tooltip } from '@/components/ui/tooltip';
import { mapServerMessages } from '@/lib/makerChatStore';
import { buildMakerUserMessage } from '../../shared/agentInputQueue';
import { buildUserMessageAttachmentPayload } from '@/lib/messageAttachmentPayload';
import { stringifyUserContent } from '@/lib/imageRef';

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
const image = { type: 'image', mimeType: 'image/png', pathOrigin: 'desktop-host', base64: png };

function historyRow(text = '', blocks: unknown[] = [image]) {
  return {
    id: 'row', clientId: 'user', sessionId: 'session', role: 'user' as const,
    createdAt: '2026-01-01T00:00:00Z', toolUseId: null,
    content: { text, images: [], files: [] },
    agentMeta: {
      delivery: 'turn' as const, autoReviewUserText: text,
      agentFacingWireContent: { type: 'user', content: blocks },
    },
  };
}

afterEach(cleanup);

describe('desktop user images on history reload', () => {
  it.each(['', 'Screenshot'])('recovers an inline clipboard image with caption "%s"', async text => {
    const payload = buildUserMessageAttachmentPayload([{
      id: 'paste', name: 'shot.png', category: 'image', ext: '.png', mimeType: 'image/png',
      path: 'clipboard://paste', size: 68, base64: png,
    }]);
    const row = historyRow(text);
    const persistedContent = stringifyUserContent(text, payload.persistImageRefs);
    const wire = buildMakerUserMessage({
      clientId: row.clientId, text, persistedContent, files: payload.serializedFiles,
      model: 'test', effort: 'medium', permissionMode: 'default', workingDir: '',
      createOpts: { agentKind: 'codex', workingDir: '', model: 'test' },
      chatMessage: { clientId: row.clientId, role: 'user', content: text, images: payload.imageAttachments },
    });
    const agentMeta = { ...row.agentMeta, agentFacingWireContent: wire };
    const [message] = mapServerMessages([{ ...row, content: JSON.parse(persistedContent), agentMeta }]);
    expect(message.content).toBe(text);
    expect(message.images).toEqual([{ mimeType: 'image/png', base64: png }]);
    const container = document.createElement('div');
    await act(async () => {
      render(
        <MemoryRouter><ConfirmDialogProvider><Tooltip.Provider>
          <UserMessage pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES} content={message.content} workingDir="" images={message.images} />
        </Tooltip.Provider></ConfirmDialogProvider></MemoryRouter>,
        { container },
      );
    });
    expect(container.querySelector('[data-user-image-tile] img')?.getAttribute('src')).toBe('data:image/png;base64,' + png);
  });

  it('preserves order without requiring file names or adding a second copy to storage', () => {
    const row = historyRow('', [image, { ...image, originalName: 'second.png' }]);
    expect(mapServerMessages([row])[0].images).toEqual([
      { mimeType: 'image/png', base64: png },
      { mimeType: 'image/png', base64: png, originalName: 'second.png' },
    ]);
    expect(row.content.images).toEqual([]);
  });

  it('prefers existing image references and ignores stale receipts after edits', () => {
    const row = historyRow();
    const ref = { url: 'xdt-image://session/a.png', mimeType: 'image/png', originalName: 'a.png' };
    expect(mapServerMessages([{ ...row, content: { ...row.content, images: [ref] } }])[0].images).toEqual([ref]);
    expect(mapServerMessages([{ ...row, agentMeta: { ...row.agentMeta, autoReviewUserText: undefined } }])[0].images).toBeUndefined();
    expect(mapServerMessages([historyRow('changed')])[0].images).toBeUndefined();
  });

  it('does not reconstruct deleted, truncated or batched messages', () => {
    const row = historyRow();
    expect(mapServerMessages([{ ...row, content: '' }])[0].images).toBeUndefined();
    for (const extra of [{ remoteContentTruncated: true }, { queuedBatchHeadClientId: 'other' }]) {
      expect(mapServerMessages([{ ...row, agentMeta: { ...row.agentMeta, ...extra } }])[0].images).toBeUndefined();
    }
  });

  it.each([
    { ...image, pathOrigin: undefined },
    { ...image, mimeType: 'image/svg+xml' },
    { ...image, base64: '' },
    { ...image, type: 'file' },
    { type: 'text', text: 'other context' },
  ])('rejects unrelated or invalid blocks %#', block => {
    expect(mapServerMessages([historyRow('', [image, block])])[0].images).toBeUndefined();
  });
});
