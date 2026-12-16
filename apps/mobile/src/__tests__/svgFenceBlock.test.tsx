// @vitest-environment jsdom
import { act, createElement, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SvgFenceBlock } from '@/session/SvgFenceBlock';
import { MessageHistoryActive } from '@/session/messageHistoryActivity';
import { svgOriginalHtml } from '@/session/svgOriginalHtml';

const clipboard = vi.hoisted(() => ({ writeClipboardText: vi.fn(async (_text: string) => undefined) }));
const webViews = vi.hoisted(() => [] as Array<Record<string, any>>);
const theme = vi.hoisted(() => ({ mode: 'light' as 'light' | 'dark' }));
const vectors = vi.hoisted(() => [] as Array<Record<string, any>>);

vi.mock('react-native', () => ({
  View: ({ children, testID, style }: any) => {
    const flat = Object.assign({}, ...[style].flat(3).filter(Boolean));
    return (
      <div
        data-testid={testID}
        data-background={flat.backgroundColor}
        data-border={flat.borderColor}
        data-radius={flat.borderRadius}
        data-padding={flat.padding}
      >
        {children}
      </div>
    );
  },
  Pressable: ({ children, onPress, disabled, testID, style }: any) => (
    <button
      data-testid={testID}
      data-background={[style].flat(2).find((part: any) => part?.backgroundColor)?.backgroundColor}
      disabled={disabled}
      onClick={onPress}
    >
      {children}
    </button>
  ),
  Modal: ({ children }: any) => <div data-testid="modal">{children}</div>,
  Alert: { alert: vi.fn() },
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
}));
vi.mock('react-native-webview', () => ({
  WebView: (props: Record<string, any>) => {
    webViews.push(props);
    return <iframe data-testid={props.testID} />;
  },
}));
vi.mock('@/session/messageActions', () => clipboard);
vi.mock('expo-file-system', () => ({ Directory: class {}, File: class {}, Paths: { cache: 'cache' } }));
vi.mock('lucide-react-native', () => Object.fromEntries(['Copy', 'Download', 'Grid2x2', 'Moon', 'Scan', 'Sun'].map(name => [name, () => null])));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/components/AppText', () => ({ Text: ({ children, testID }: any) => <span data-testid={testID}>{children}</span> }));
vi.mock('@/theme', () => ({
  useTheme: () => ({ colors: { border: '#3a3a3a' }, mode: theme.mode }),
  lightColors: { surface: '#ffffff', surfaceElevated: '#fffffc', border: '#e5e5e5' },
  darkColors: { surface: '#111111' },
  radius: { container: 12 }, spacing: { xs: 4, sm: 8, md: 12 }, textStyles: {},
}));
vi.mock('@/session/PreviewChrome', () => ({
  PreviewHeader: ({ name, detail, onClose }: any) => (
    <header>
      <span data-testid="viewer-title">{name}</span>
      <span data-testid="viewer-detail">{detail}</span>
      <button data-testid="viewer-close" onClick={onClose} />
    </header>
  ),
  PreviewFooter: ({ children }: any) => <footer>{children}</footer>,
  PreviewIconButton: ({ onPress, testID, label }: any) => <button data-testid={testID} aria-label={label} onClick={onPress} />,
}));
vi.mock('@/session/RichAnswer', () => ({
  richPalette: () => ({}),
  AnswerVector: (props: any) => {
    vectors.push(props);
    return <svg data-testid="vector" data-shapes={props.node.props.shapes.length} />;
  },
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  container = document.createElement('div');
  root = createRoot(container);
  webViews.length = 0;
  vectors.length = 0;
  theme.mode = 'light';
  clipboard.writeClipboardText.mockClear();
});
afterEach(() => act(() => root.unmount()));

const drawable = '<svg width="120" height="80" viewBox="0 0 120 80"><title>Boxes</title><rect x="10" y="10" width="40" height="30" fill="#2563eb"/><circle cx="90" cy="40" r="20"/></svg>';
const byId = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`);
async function render(text: string, interactive = true) {
  await act(async () => root.render(createElement(SvgFenceBlock, {
    text,
    interactive,
    source: <pre data-testid="source">{text}</pre>,
  })));
}
const press = (id: string) => act(async () => byId(id)!.click());

describe('SvgFenceBlock', () => {
  it('closes an original SVG viewer when switching between retained histories', async () => {
    const renderHistories = (active: 'a' | 'b') => act(async () => root.render(
      <>
        <MessageHistoryActive.Provider value={active === 'a'}>
          <section data-testid="history-a"><SvgFenceBlock text={drawable} /></section>
        </MessageHistoryActive.Provider>
        <MessageHistoryActive.Provider value={active === 'b'}>
          <section data-testid="history-b"><SvgFenceBlock text={drawable.replace('Boxes', 'Circles')} /></section>
        </MessageHistoryActive.Provider>
      </>,
    ));
    const inHistory = (history: 'a' | 'b', id: string) =>
      byId(`history-${history}`)!.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`);
    const original = (history: 'a' | 'b') => inHistory(history, 'message.svgOriginalViewer');
    const originalControl = (history: 'a' | 'b') => inHistory(history, 'message.svgViewOriginal');

    await renderHistories('a');
    await act(async () => originalControl('a')!.click());
    expect(original('a')).not.toBeNull();

    await renderHistories('b');
    expect(original('a')).toBeNull();
    expect(originalControl('a')).toBeNull();
    await act(async () => originalControl('b')!.click());
    expect(original('b')).not.toBeNull();
    expect(inHistory('b', 'viewer-title')?.textContent).toBe('Circles');

    await renderHistories('a');
    expect(original('b')).toBeNull();
    expect(original('a')).toBeNull();
    await act(async () => originalControl('a')!.click());
    expect(inHistory('a', 'viewer-title')?.textContent).toBe('Boxes');
  });

  it('draws a convertible fence natively and toggles to the source', async () => {
    await render(drawable);
    expect(byId('vector')?.getAttribute('data-shapes')).toBe('2');
    expect(byId('source')).toBeNull();
    expect(webViews).toHaveLength(0);
    expect(byId('message.svgToggle')?.textContent).toBe('message.svg.viewSource');
    await press('message.svgToggle');
    expect(byId('vector')).toBeNull();
    expect(byId('source')?.textContent).toBe(drawable);
    expect(byId('message.svgToggle')?.textContent).toBe('message.svg.viewImage');
    expect(byId('message.svgCopy')).toBeNull();
    expect(byId('message.svgViewOriginal')).not.toBeNull();
    await press('message.svgToggle');
    expect(byId('vector')).not.toBeNull();
  });

  it('copies the raw source text', async () => {
    await render(drawable);
    await press('message.svgCopy');
    expect(clipboard.writeClipboardText).toHaveBeenCalledWith(drawable);
  });

  it('falls back to the source with a hint when nothing can be drawn', async () => {
    await render('<svg viewBox="0 0 10 10"><script>alert(1)</script></svg>');
    expect(byId('vector')).toBeNull();
    expect(byId('source')).not.toBeNull();
    expect(byId('message.svgUnsupported')?.textContent).toBe('message.svg.unsupported');
    expect(byId('message.svgToggle')).toBeNull();
    expect(byId('message.svgViewOriginal')).not.toBeNull();
  });

  it('creates the locked-down viewer only while open', async () => {
    await render(drawable);
    expect(byId('message.svgOriginalWebView')).toBeNull();
    await press('message.svgDrawing');
    expect(webViews.length).toBeGreaterThan(0);
    const props = webViews.at(-1)!;
    expect(props.javaScriptEnabled).toBe(false);
    expect(props.allowFileAccess).toBe(false);
    expect(props.originWhitelist).toEqual(['about:*']);
    expect(props.onShouldStartLoadWithRequest({ url: 'https://example.com' })).toBe(false);
    expect(props.source.html).toContain("default-src 'none'; img-src data:");
    expect(byId('viewer-title')?.textContent).toBe('Boxes');
    expect(byId('viewer-detail')?.textContent).toMatch(/^120 × 80 · /);
    await press('message.svgBackdrop');
    expect(webViews.at(-1)!.source.html).toContain('background:#111111');
    await press('viewer-close');
    expect(byId('message.svgOriginalWebView')).toBeNull();
  });

  it('shows no actions and opens nothing when not interactive', async () => {
    await render(drawable, false);
    expect(byId('message.svgToggle')).toBeNull();
    expect((byId('message.svgDrawing') as HTMLButtonElement).disabled).toBe(true);
  });

  it('defers renderSource while drawn and preserves memo across parent re-renders', async () => {
    const renderSource = vi.fn((svgText: string) => <pre data-testid="lazy-source">{svgText}</pre>);
    let bumpParent!: () => void;
    function Harness() {
      const [tick, setTick] = useState(0);
      bumpParent = () => setTick((value) => value + 1);
      return (
        <div data-tick={String(tick)}>
          <SvgFenceBlock text={drawable} renderSource={renderSource} />
        </div>
      );
    }

    await act(async () => root.render(createElement(Harness)));
    expect(vectors).toHaveLength(1);
    expect(renderSource).not.toHaveBeenCalled();
    expect(byId('lazy-source')).toBeNull();

    await act(async () => {
      bumpParent();
      bumpParent();
    });
    expect(container.firstElementChild?.getAttribute('data-tick')).toBe('2');
    expect(vectors).toHaveLength(1);
    expect(renderSource).not.toHaveBeenCalled();

    await press('message.svgToggle');
    expect(renderSource).toHaveBeenCalledTimes(1);
    expect(renderSource).toHaveBeenCalledWith(drawable);
    expect(byId('lazy-source')?.textContent).toBe(drawable);

    await press('message.svgToggle');
    expect(byId('lazy-source')).toBeNull();
    expect(renderSource).toHaveBeenCalledTimes(1);
  });

  it('invokes renderSource immediately when svg cannot be drawn natively', async () => {
    const unsupported = '<svg viewBox="0 0 10 10"><script>alert(1)</script></svg>';
    const renderSource = vi.fn((svgText: string) => <pre data-testid="lazy-fallback">{svgText}</pre>);
    await act(async () => root.render(createElement(SvgFenceBlock, { text: unsupported, renderSource })));
    expect(vectors).toHaveLength(0);
    expect(renderSource).toHaveBeenCalledTimes(1);
    expect(renderSource).toHaveBeenCalledWith(unsupported);
    expect(byId('lazy-fallback')?.textContent).toBe(unsupported);
  });
});

describe('svgOriginalHtml', () => {
  const html = (source: string) => svgOriginalHtml({
    source, backdrop: 'light', size: 'fit', colors: { light: '#fff', dark: '#000', checker: '#ccc' },
  });

  it('holds the original as a single data: image under a no-script CSP', () => {
    const page = html('<svg viewBox="0 0 10 10"><script>alert(1)</script><rect width="10" height="10"/></svg>');
    expect(page).toContain(`content="default-src 'none'; img-src data:; style-src 'unsafe-inline'"`);
    expect(page.match(/<img /g)).toHaveLength(1);
    expect(page).toContain('src="data:image/svg+xml;charset=utf-8,');
    expect(page).not.toMatch(/<script|<svg|<rect/i);
  });

  it('cannot break out of the src attribute', () => {
    const page = html('<svg viewBox="0 0 10 10"><text>"><script>x</script></text></svg>');
    const img = page.slice(page.indexOf('<img '));
    expect(img.match(/"/g)).toHaveLength(4);
    expect(page).not.toMatch(/<script/i);
  });

  it('keeps original colors in both modes and wraps only the picture in a light canvas in dark mode', async () => {
    await render(drawable);
    expect(byId('message.svgDrawing')!.hasAttribute('data-background')).toBe(false);
    expect(byId('message.svgCanvas')).toBeNull();
    const light = vectors.at(-1)!;
    expect(light.rawColors).toBe(true);
    expect(light.node.props.shapes[0]).toMatchObject({ fill: '#2563eb' });
    theme.mode = 'dark';
    await render(drawable);
    expect(byId('message.svgDrawing')!.hasAttribute('data-background')).toBe(false);
    const canvas = byId('message.svgCanvas')!;
    expect(canvas.getAttribute('data-background')).toBe('#fffffc');
    expect(canvas.getAttribute('data-border')).toBe('#3a3a3a');
    expect(canvas.getAttribute('data-radius')).toBe('12');
    expect(canvas.getAttribute('data-padding')).toBe('8');
    expect(canvas.querySelector('[data-testid="vector"]')).not.toBeNull();
    expect(vectors.at(-1)!.node.props.shapes).toEqual(light.node.props.shapes);
  });

  it('lets an svg that supports day and night follow the theme without a canvas', async () => {
    theme.mode = 'dark';
    await render('<svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><path d="M3 3 L21 21"/></svg>');
    expect(byId('message.svgCanvas')).toBeNull();
    expect(vectors.at(-1)!.node.props.shapes[0]).toMatchObject({ stroke: 'primary' });
    const schemed = '<svg viewBox="0 0 10 10"><style>rect { fill: #111111 } @media (prefers-color-scheme: dark) { rect { fill: #eeeeee } }</style><rect width="5" height="5"/></svg>';
    await render(schemed);
    expect(byId('message.svgCanvas')).toBeNull();
    expect(vectors.at(-1)!.node.props.shapes[0]).toMatchObject({ fill: '#eeeeee' });
    theme.mode = 'light';
    await render(schemed);
    expect(vectors.at(-1)!.node.props.shapes[0]).toMatchObject({ fill: '#111111' });
  });
});
