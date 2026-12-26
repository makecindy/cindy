// @vitest-environment jsdom

import { createElement } from 'react';
import { renderToStaticMarkup as render } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { parseSessionRemoteModelDisplay } from '@cindy/maker-shared';
import { MobileModelIconMark } from '@/session/MobileProviderMark';
import { SharedRemoteModelMark } from '@/session/SharedRemoteModelMark';

vi.mock('expo-image', () => ({
  Image: ({ source }: { source: { uri: string } }) =>
    createElement('img', { src: source.uri, alt: '' }),
}));
vi.mock('react-native', () => ({
  View: ({ children }: any) => createElement('div', null, children),
  StyleSheet: { create: (styles: unknown) => styles },
}));
vi.mock('@/components/AppText', () => ({
  Text: ({ children }: any) => createElement('span', null, children),
}));
vi.mock('react-native-svg', () => ({
  default: ({ children, ...props }: any) => createElement('svg', props, children),
  G: ({ children, ...props }: any) => createElement('g', props, children),
  Defs: ({ children }: any) => createElement('defs', null, children),
  LinearGradient: ({ children, ...props }: any) =>
    createElement('linearGradient', props, children),
  Stop: (props: any) => createElement('stop', props),
  Path: (props: any) => createElement('path', props),
}));
vi.mock('@/theme', () => ({
  useTheme: () => ({ mode: 'light', colors: { textSecondary: 'currentColor' } }),
  useThemedStyles: (factory: any) => factory({ textSecondary: 'currentColor' }),
}));
vi.mock('lucide-react-native', () => ({
  Sparkles: ({ color, strokeWidth }: any) =>
    createElement('i', { 'data-lucide': 'Sparkles', 'data-color': color, 'data-stroke': strokeWidth }),
}));
vi.mock('@/session/RemoteSourceMark', () => ({
  RemoteSourceMark: ({ children }: any) =>
    createElement('div', { 'data-remote': true }, children),
}));

function renderShared(raw: unknown, providerId: string | null, remote = true) {
  return render(
    <SharedRemoteModelMark
      display={parseSessionRemoteModelDisplay(raw)}
      providerId={providerId}
      remote={remote}
    />,
  );
}

function visibleText(markup: string): string {
  return markup.replace(/<[^>]*>/g, '');
}

describe('SharedRemoteModelMark', () => {
  it('renders the projected model icon and provider mark with the remote indicator', () => {
    const modelMark = renderShared(
      { modelName: 'Claude Opus', modelIcon: 'claude', providerLogoKind: 'anthropic' },
      'byok-shared',
    );
    expect(modelMark).toBe(render(
      <MobileModelIconMark
        icon="claude"
        name="Claude Opus"
        providerId="byok-shared"
        logoKind="anthropic"
        remote
      />,
    ));
    expect(modelMark).toContain('<path');
    expect(modelMark).toContain('data-remote="true"');
    expect(visibleText(modelMark)).toBe('');

    const providerMark = renderShared(
      { modelName: 'Gemini Pro', providerLogoKind: 'google' },
      'byok-shared',
    );
    expect(providerMark).toContain('<path');
    expect(visibleText(providerMark)).toBe('');
  });

  it('uses the projected model name for the monogram instead of the route provider id', () => {
    const mark = renderShared({ modelName: 'Qwen 3', effort: 'high' }, 'byok-shared');
    expect(visibleText(mark)).toBe('Q');
    expect(mark).not.toContain('>B<');
    expect(mark).toContain('data-remote="true"');
  });

  it('uses the projected model name when the route provider id is empty', () => {
    const mark = renderShared({ modelName: 'Qwen 3' }, '');
    expect(visibleText(mark)).toBe('Q');
    expect(mark).not.toContain('?');
  });

  it('renders no mark when the projection has no model name', () => {
    expect(renderShared({ effort: 'high' }, null)).toBe('');
    expect(renderShared({ effort: 'high' }, '')).toBe('');
    expect(renderShared({ modelIcon: 'claude', providerLogoKind: 'anthropic' }, 'byok-shared')).toBe('');
    expect(render(
      <SharedRemoteModelMark display={null} providerId="byok-shared" remote />,
    )).toBe('');
  });
});
