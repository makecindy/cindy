// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import { withToolProcessMedia } from '@cindy/maker-shared/tool-process-media';
import { EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES } from '@/cindy-brain/PluginUiContributions';
import { AgentActionRow, GeneratedImagesShownOutsideContext } from '@/components/chat/AgentActionRow';
import { buildRenderItems } from '@/components/chat/MessageStream';
import type { ChatMessage } from '@/lib/makerChatStore';

vi.mock('@/components/chat/ChatImageView', () => ({
  ChatImageView: ({ src }: { src: string }) => <img data-testid="step-image" src={src} alt="" />,
}));
vi.mock('@/components/chat/ChatVideoView', () => ({
  ChatVideoView: ({ src }: { src: string }) => <video data-testid="step-video" src={src} />,
}));
vi.mock('@/cindy-brain/useInstalledGhosts', () => ({ useInstalledGhosts: () => [] }));

const poster = `cindy-media://blobs/${'a'.repeat(64)}.png`;
const screenshot = `cindy-media://blobs/${'b'.repeat(64)}.png`;

function step(id: string, toolName: string, result: string, extra: Partial<ChatMessage> = {}): ChatMessage[] {
  return [
    { clientId: `${id}-use`, role: 'tool_use', content: '', toolName, toolUseId: id, toolInput: {}, ...extra },
    { clientId: `${id}-result`, role: 'tool_result', content: result, toolUseId: id },
  ];
}

function mediaUrls(messages: ChatMessage[]): string[] {
  return buildRenderItems(messages).items.flatMap((item) => item.type === 'tool_media' ? item.items.map((media) => media.url) : []);
}

function renderRow(message: ChatMessage, result: string, shownOutside: boolean) {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement('div');
  const root = createRoot(host);
  const row = <AgentActionRow pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES} message={message} toolResult={result} />;
  act(() => root.render(shownOutside
    ? <GeneratedImagesShownOutsideContext.Provider value>{row}</GeneratedImagesShownOutsideContext.Provider>
    : row));
  const images = [...host.querySelectorAll('[data-testid="step-image"]')].map((image) => image.getAttribute('src'));
  act(() => root.unmount());
  return images;
}

describe('generated image steps', () => {
  const generated = withToolProcessMedia('Generated poster', [{ kind: 'image', url: poster }]);
  const captured = withToolProcessMedia('Captured page', [{ kind: 'image', url: screenshot }]);
  const generateStep = step('gen', 'generate_image', generated, { acp: { kind: 'other' } });

  it('shows the generated image beside the folded work instead of only inside the step', () => {
    const messages: ChatMessage[] = [
      { clientId: 'u1', role: 'user', content: 'Draw a poster' },
      ...step('read', 'Read', captured),
      ...generateStep,
      { clientId: 'a1', role: 'assistant', content: 'Here is the poster.' },
    ];
    expect(mediaUrls(messages)).toEqual([poster]);
    expect(renderRow(generateStep[0], generated, true)).toEqual([]);
    expect(renderRow(generateStep[0], generated, false)).toEqual([poster]);
  });

  it('leaves screenshots, delivered images and other image tools where they were', () => {
    const readStep = step('read', 'Read', captured);
    expect(mediaUrls([{ clientId: 'u1', role: 'user', content: 'Look' }, ...readStep])).toEqual([]);
    expect(renderRow(readStep[0], captured, true)).toEqual([screenshot]);

    const delivered = JSON.stringify({ ok: true, kind: 'generation', xdt_image_url: poster, filename: 'poster.png' });
    expect(mediaUrls([{ clientId: 'u1', role: 'user', content: 'Draw' }, ...step('codex', 'imagegen', delivered)])).toEqual([poster]);

    const mcpStep = step('mivo', 'mcp__mivo__generate_image', generated);
    expect(mediaUrls([{ clientId: 'u1', role: 'user', content: 'Draw' }, ...mcpStep])).toEqual([]);
    expect(renderRow(mcpStep[0], generated, true)).toEqual([poster]);
  });

  it('does not repeat an image the answer already shows', () => {
    const messages: ChatMessage[] = [
      { clientId: 'u1', role: 'user', content: 'Draw a poster' },
      ...generateStep,
      { clientId: 'a1', role: 'assistant', content: `Here it is:\n\n![poster](${poster})` },
    ];
    expect(mediaUrls(messages)).toEqual([]);
  });
});
