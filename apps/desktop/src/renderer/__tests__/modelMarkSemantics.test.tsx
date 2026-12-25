// @vitest-environment jsdom

import { fireEvent, render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { AnthropicMark } from '@/components/icons/AnthropicMark';
import { ClaudeMark } from '@/components/icons/ClaudeMark';
import { CodexMark } from '@/components/icons/CodexMark';
import { OpenAIMark } from '@/components/icons/OpenAIMark';
import { ProviderLogoMark } from '@/components/icons/ProviderLogoMark';
import { XDIncMark } from '@/components/icons/XDIncMark';
import { ModelIconMark, ProviderMark } from '@/components/new-chat/ModelSelector';

function firstPath(ui: React.ReactNode): string | null {
  return render(ui).container.querySelector('path')?.getAttribute('d') ?? null;
}

describe('model mark semantics', () => {
  it('renders the custom icon as an image and restores the original mark', () => {
    const icon = '<svg xmlns="http://www.w3.org/2000/svg"><path d="M1 1h2v2z"/></svg>';
    const mark = (customIcon?: string) => (
      <ProviderMark providerId="byok-test" name="Enterprise Codex" logoKind="openai-spectrum" customIcon={customIcon} />
    );
    const view = render(mark(icon));
    const image = view.container.querySelector('img')!;
    expect(image.getAttribute('src')).toBe(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(icon)}`);
    expect(view.container.querySelector('svg')).toBeNull();
    fireEvent.error(image);
    expect(view.container.querySelector('linearGradient')).toBeTruthy();
    expect(view.container.querySelector('img')).toBeNull();
    view.rerender(mark(icon.replace('M1', 'M2')));
    expect(view.container.querySelector('img')).toBeTruthy();
    view.rerender(mark());
    expect(view.container.querySelector('linearGradient')).toBeTruthy();
  });

  it('uses a connection mark in the model picker even when the model has its own brand', () => {
    const model = (logoKind?: 'personal' | 'work' | 'mark-magpie') =>
      firstPath(<ModelIconMark providerId="zhipu-glm-cn" icon="claude" logoKind={logoKind} />);
    expect(model('work')).toBe(firstPath(<ProviderMark providerId="zhipu-glm-cn" logoKind="work" />));
    expect(model('work')).not.toBe(model('personal'));
    expect(model('mark-magpie')).toBe(firstPath(<ProviderMark providerId="magpie" />));
    expect(model()).toBe(firstPath(<AnthropicMark />));
  });

  it('keeps model brand marks over an uploaded provider PNG and uses the PNG only as fallback', () => {
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAADAAAAAwCAYAAABXAvmHAAAAH0lEQVR4nO3BAQEAAACCIP+vbkhAAQAAAAAAAAAALwYkMAAB5ewAXAAAAABJRU5ErkJggg==';
    const openaiPath = firstPath(<OpenAIMark />);
    const anthropicPath = firstPath(<AnthropicMark />);

    for (const [icon, expected] of [['gpt', openaiPath], ['codex', openaiPath], ['claude', anthropicPath]] as const) {
      const view = render(
        <ModelIconMark providerId="byok-test" name="Relay Studio" icon={icon} logoKind="openai-spectrum" customIcon={png} />,
      );
      expect(view.container.querySelector('svg path')?.getAttribute('d')).toBe(expected);
      expect(view.container.querySelector('img')).toBeNull();
      view.unmount();
    }

    for (const icon of [undefined, 'unknown-brand']) {
      const view = render(
        <ModelIconMark providerId="byok-test" name="Relay Studio" icon={icon} customIcon={png} />,
      );
      expect(view.container.querySelector('img')?.getAttribute('src')).toBe(png);
      expect(view.container.querySelector('svg')).toBeNull();
      view.unmount();
    }
  });

  it('keeps spectrum marks independent when another instance is removed', () => {
    const marks = (showFirst: boolean) => <>
      {showFirst && <ProviderMark key="selector" providerId="byok-test" logoKind="openai-spectrum" />}
      <ModelIconMark key="composer" providerId="byok-test" logoKind="openai-spectrum" />
    </>;
    const view = render(marks(true));
    const ids = [...view.container.querySelectorAll('linearGradient')].map(node => node.id);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
    for (const svg of view.container.querySelectorAll('svg')) {
      expect(svg.querySelector('path[fill^="url"]')?.getAttribute('fill'))
        .toBe(`url(#${svg.querySelector('linearGradient')?.id})`);
    }
    view.rerender(marks(false));
    expect(view.container.querySelector('linearGradient')?.id).toBe(ids[1]);
    expect(view.container.querySelector('path[fill^="url"]')?.getAttribute('fill')).toBe(`url(#${ids[1]})`);
  });

  it('preserves the original XD glyph and theme color while other identities use Cindy', () => {
    const xdPath = firstPath(<XDIncMark />);
    expect(firstPath(<ProviderMark providerId="xd" logoKind="xd" />)).toBe(xdPath);
    expect(firstPath(<ModelIconMark providerId="xd" logoKind="xd" />)).toBe(xdPath);
    expect(firstPath(<ProviderMark providerId="xd" />)).not.toBe(xdPath);
    expect(firstPath(<ModelIconMark providerId="xd" logoKind="xd" icon="claude" />)).toBe(firstPath(<AnthropicMark />));
    const view = render(<ProviderMark providerId="xd" logoKind="xd" colorClass="text-white" />);
    expect(view.container.querySelector('svg')?.classList.contains('text-white')).toBe(true);
    expect([...view.container.querySelectorAll('path')].every(p => p.getAttribute('fill') === 'currentColor')).toBe(true);
    expect(view.container.querySelector('img')).toBeNull();
  });
  it('keeps the model-vendor marks monochrome and preserves the size/className API', () => {
    const anthropic = render(<AnthropicMark size={18} className="brand-mark" />);
    const anthropicSvg = anthropic.container.querySelector('svg');
    expect(anthropicSvg?.getAttribute('width')).toBe('18');
    expect(anthropicSvg?.getAttribute('height')).toBe('18');
    expect(anthropicSvg?.getAttribute('class')).toBe('brand-mark');
    expect(anthropic.container.querySelector('path')?.getAttribute('fill')).toBe('currentColor');

    const openai = render(<OpenAIMark size={16} className="brand-mark" />);
    expect(openai.container.querySelector('svg')?.getAttribute('width')).toBe('16');
    expect(openai.container.querySelector('path')?.getAttribute('fill')).toBe('currentColor');
  });

  it('uses vendor marks for provider/model metadata and keeps Agent glyphs distinct', () => {
    const anthropicPath = firstPath(<AnthropicMark />);
    const openaiPath = firstPath(<OpenAIMark />);

    expect(firstPath(<ProviderMark providerId="anthropic" />)).toBe(anthropicPath);
    expect(firstPath(<ProviderMark providerId="openai" />)).toBe(openaiPath);
    expect(firstPath(<ProviderMark providerId="xai" />)).toBe(
      firstPath(<ProviderLogoMark providerId="xai" />),
    );
    expect(
      firstPath(<ProviderMark providerId="renamed-kimi" name="My Kimi" logoKind="moonshot" />),
    ).toBe(firstPath(<ProviderLogoMark providerId="renamed-kimi" logoKind="moonshot" />));
    const unknownLogo = render(
      <ProviderMark
        providerId="future-provider"
        name="My Provider"
        logoKind={'future-brand' as never}
      />,
    );
    expect(unknownLogo.container.querySelector('svg')).toBeNull();
    expect(unknownLogo.container.textContent).toBe('M');
    expect(firstPath(<ModelIconMark icon="claude" providerId="xd" />)).toBe(anthropicPath);
    expect(firstPath(<ModelIconMark icon="openai" providerId="xd" />)).toBe(openaiPath);

    expect(firstPath(<ClaudeMark />)).not.toBe(anthropicPath);
    expect(firstPath(<CodexMark />)).not.toBe(openaiPath);
  });

  it('optically strengthens the mono Codex glyph and adapts its sidebar stroke weight', () => {
    const small = render(<CodexMark size={12} />);
    const smallGroup = small.container.querySelector('g');
    const smallPaths = small.container.querySelectorAll('path');
    expect(smallGroup?.getAttribute('transform')).toBe(
      'translate(12 12) scale(1.1) translate(-12 -12)',
    );
    expect(smallPaths[0]?.getAttribute('stroke-width')).toBe('2');
    expect(smallPaths[1]?.getAttribute('fill')).toBe('currentColor');
    expect(smallPaths[1]?.getAttribute('stroke')).toBe('currentColor');
    expect(smallPaths[1]?.getAttribute('stroke-width')).toBe('0.5');

    const large = render(<CodexMark size={16} />);
    expect(large.container.querySelector('path')?.getAttribute('stroke-width')).toBe('1.6');

    const brand = render(<CodexMark size={12} variant="brand" />);
    expect(brand.container.querySelector('g')).toBeNull();
    expect(brand.container.querySelector('path')?.hasAttribute('stroke')).toBe(false);
  });
});
