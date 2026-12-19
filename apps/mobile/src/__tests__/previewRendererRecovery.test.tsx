// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ModelDocumentPreview } from '@/session/ModelDocumentPreview';
import { DiagramDocumentPreview } from '@/session/DiagramDocumentPreview';

const fixture = vi.hoisted(() => ({ views: 0, gone: new Map<number, () => void>() }));

vi.mock('react-native', () => ({
  ActivityIndicator: () => <span data-testid="loading" />,
  Pressable: ({ onPress, children }: { onPress(): void; children: ReactNode }) => <button onClick={onPress}>{children}</button>,
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  StyleSheet: { create: (styles: unknown) => styles, absoluteFill: {} },
}));
vi.mock('react-native-webview', async () => {
  const React = await import('react');
  return { WebView: ({ onRenderProcessGone, onMessage }: {
    onRenderProcessGone?(event: { nativeEvent: { didCrash: boolean } }): void;
    onMessage?(event: { nativeEvent: { data: string } }): void;
  }) => {
    const [id] = React.useState(() => ++fixture.views);
    React.useLayoutEffect(() => {
      fixture.gone.set(id, () => onRenderProcessGone?.({ nativeEvent: { didCrash: false } }));
    }, [id, onRenderProcessGone]);
    return <div data-webview={id}>
      <button data-testid="gone" onClick={() => onRenderProcessGone?.({ nativeEvent: { didCrash: false } })} />
      <button data-testid="ready" onClick={() => onMessage?.({ nativeEvent: { data: 'ready' } })} />
    </div>;
  } };
});
vi.mock('expo-file-system', () => ({ File: class { size = 5; async base64() { return 'aGVsbG8='; } } }));
vi.mock('lucide-react-native', () => ({ RotateCcw: () => null }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/components/AppText', () => ({ Text: ({ children }: { children: ReactNode }) => <span>{children}</span> }));
vi.mock('@/theme', () => ({ spacing: {}, textStyles: {}, useTheme: () => ({ colors: {}, mode: 'light' }) }));
vi.mock('@/session/PreviewChrome', () => ({ PreviewIconButton: () => null, PreviewToolbar: () => null }));
vi.mock('@/session/mermaidWebView', () => ({ MermaidDiagramWebView: () => null }));
vi.mock('@/session/webviewRuntimeAssets', () => ({
  getCachedDrawioRuntime: () => 'synthetic drawio source',
  getCachedModelViewerRuntime: () => 'synthetic viewer source',
  loadDrawioRuntime: async () => '',
  loadModelViewerRuntime: async () => 'synthetic viewer source',
}));

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  fixture.views = 0;
  fixture.gone.clear();
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});
const view = () => host.querySelector('[data-webview]');
const press = (id: string) => act(() => host.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)!.click());

async function verifyRecovery() {
  expect(view()?.getAttribute('data-webview')).toBe('1');
  press('gone');
  expect(Boolean(view())).toBe(false);
  expect(host.textContent).toContain('files.preview.readFailed');
  await act(async () => { await Promise.resolve(); });
  expect(fixture.views).toBe(1);
  const retry = [...host.querySelectorAll('button')].find(button => button.textContent === 'message.attachmentPreview.retry');
  expect(Boolean(retry)).toBe(true);
  await act(async () => retry!.click());
  expect(view()?.getAttribute('data-webview')).toBe('2');
  expect(host.textContent).not.toContain('files.preview.readFailed');
  act(() => fixture.gone.get(1)?.());
  expect(view()?.getAttribute('data-webview')).toBe('2');
}

it('releases the blank Android model viewer and allows retry after its loaded renderer is reclaimed', async () => {
  await act(async () => root.render(<ModelDocumentPreview uri="file:///synthetic.glb" name="synthetic.glb" />));
  press('ready');
  await verifyRecovery();
});

it('releases an Android draw.io viewer and allows retry after renderer termination', async () => {
  await act(async () => root.render(<DiagramDocumentPreview source="<mxfile/>" name="synthetic.drawio" />));
  await verifyRecovery();
});

it('keeps a replacement diagram source mounted after a callback from the previous renderer', async () => {
  await act(async () => root.render(<DiagramDocumentPreview source="<mxfile/>" name="synthetic.drawio" />));
  const oldGone = fixture.gone.get(1);
  await act(async () => root.render(<DiagramDocumentPreview source="<mxfile>replacement</mxfile>" name="synthetic.drawio" />));
  act(() => oldGone?.());
  expect(Boolean(view())).toBe(true);
  expect(host.textContent).not.toContain('files.preview.readFailed');
});

it('does not restart a retained background preview until the user requests Retry', async () => {
  const render = (hidden: boolean) => act(async () => root.render(
    <div hidden={hidden}><DiagramDocumentPreview source="<mxfile/>" name="synthetic.drawio" /></div>,
  ));
  await render(false);
  await render(true);
  await act(async () => { fixture.gone.get(1)?.(); await Promise.resolve(); });
  expect(fixture.views).toBe(1);
  expect(Boolean(view())).toBe(false);
  await render(false);
  expect(fixture.views).toBe(1);
  expect(host.textContent).toContain('message.attachmentPreview.retry');
});
