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
  ChatImageView: ({ src, filename }: { src: string; filename: string }) => <img data-testid="step-image" src={src} alt={filename} />,
}));
vi.mock('@/components/chat/ChatVideoView', () => ({
  ChatVideoView: ({ src, filename }: { src: string; filename: string }) => <video data-testid="step-video" src={src} aria-label={filename} />,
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

function renderStepMedia(message: ChatMessage, result: string, shownOutside: boolean) {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement('div');
  const root = createRoot(host);
  const row = <AgentActionRow pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES} message={message} toolResult={result} />;
  act(() => root.render(shownOutside
    ? <GeneratedImagesShownOutsideContext.Provider value>{row}</GeneratedImagesShownOutsideContext.Provider>
    : row));
  const media = [...host.querySelectorAll('[data-testid="step-image"], [data-testid="step-video"]')].map((item) => ({
    kind: item.tagName === 'IMG' ? 'image' : 'video',
    src: item.getAttribute('src'),
    filename: item.getAttribute('alt') ?? item.getAttribute('aria-label'),
  }));
  act(() => root.unmount());
  return media;
}

function renderRow(message: ChatMessage, result: string, shownOutside: boolean) {
  return renderStepMedia(message, result, shownOutside).filter((item) => item.kind === 'image').map((item) => item.src);
}

describe('generated image steps', () => {
  const generated = withToolProcessMedia('Generated poster', [{ kind: 'image', url: poster }]);
  const captured = withToolProcessMedia('Captured page', [{ kind: 'image', url: screenshot }]);
  const generateStep = step('gen', 'generate_image', generated, { acp: { kind: 'other' } });

  it('shows decoded step media filenames without query or fragment and preserves the original sources', () => {
    const image = 'https://example.invalid/preview/%E5%9B%BE%201.png?width=640#detail';
    const video = 'https://example.invalid/meeting%20clip.mp4?size=small#t=2';
    const result = withToolProcessMedia('Preview', [{ kind: 'image', url: image }, { kind: 'video', url: video }]);
    expect(renderStepMedia(step('read', 'Read', result)[0], result, true)).toEqual([
      { kind: 'image', src: image, filename: '图 1.png' },
      { kind: 'video', src: video, filename: 'meeting clip.mp4' },
    ]);
  });

  it('falls back to the media kind for unnamed sources and excludes data and blob URLs', () => {
    const image = 'https://example.invalid/?size=large';
    const video = 'https://example.invalid/#t=2';
    const result = withToolProcessMedia('Preview', [
      { kind: 'image', url: image },
      { kind: 'video', url: video },
      { kind: 'image', url: 'data:image/png;base64,AA==' },
      { kind: 'video', url: 'blob:https://example.invalid/clip' },
    ]);
    expect(renderStepMedia(step('read', 'Read', result)[0], result, true)).toEqual([
      { kind: 'image', src: image, filename: 'image' },
      { kind: 'video', src: video, filename: 'video' },
    ]);
  });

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

  it('shows new command images and imported images in their own steps', () => {
    const saved = withToolProcessMedia('saved shot.png', [{ kind: 'image', url: screenshot }]);
    expect(renderRow(step('bash', 'Bash', saved, { toolInput: { command: 'shoot shot.png' } })[0], saved, true)).toEqual([screenshot]);

    const imported = JSON.stringify({ ok: true, xdt_image_urls: [poster], url: poster, filename: 'poster.png' });
    for (const name of ['mcp__cindy__media', 'mcp:cindy:media']) {
      const importStep = step('import', name, imported, { toolInput: { action: 'import_image', path: '/tmp/poster.png' } });
      expect(renderRow(importStep[0], imported, true)).toEqual([poster]);
      expect(renderRow(importStep[0], imported, false)).toEqual([poster]);
    }
  });
});

describe('steps still waiting for their own result', () => {
  it('does not show or settle them with the result of the step before', () => {
    const [bash, bashResult] = step('bash', 'Bash', 'exit code 0', { toolInput: { command: 'node shoot.mjs' } });
    const [read, readResult] = step('read', 'Read', 'image read', { toolInput: { file_path: '/tmp/last.jpg' } });
    const calls = (messages: ChatMessage[]) => buildRenderItems(messages).items.flatMap((item) => 'toolCalls' in item
      ? item.toolCalls.map((call) => [call.clientId, item.resultMap.get(call.clientId), item.settledIds.has(call.clientId)])
      : []);
    expect(calls([bash, read, bashResult])).toEqual([
      ['bash-use', 'exit code 0', true],
      ['read-use', undefined, false],
    ]);
    expect(calls([bash, read, bashResult, readResult])).toEqual([
      ['bash-use', 'exit code 0', true],
      ['read-use', 'image read', true],
    ]);
  });
});
